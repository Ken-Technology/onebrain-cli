// The S-tier contract's REST shapes: what task 03 declared ahead of the tasks that fill it.
import { expect, it } from 'vitest';
import { openApiInfo } from '../src/app.ts';
import { ID, type RouteCase, send, testApp, W } from './helpers.ts';

type Schema = { required?: string[]; properties?: Record<string, { enum?: unknown[] }> };
const doc = testApp().getOpenAPI31Document(openApiInfo) as unknown as {
  components: { schemas: Record<string, Schema> };
};
const schemas = doc.components.schemas;

it('registers the new components', () => {
  for (const name of [
    'Brief',
    'Digest',
    'Expert',
    'Erasure',
    'Quality',
    'Why',
    'FeedbackBody',
    'ErasureBody',
    'DeletedSources',
  ]) {
    expect(Object.keys(schemas), name).toContain(name);
  }
});

it('widens the status and kind lists', () => {
  expect(schemas.Memory?.properties?.status?.enum).toEqual([
    'unreviewed',
    'accepted',
    'rejected',
    'retired',
    'archived',
  ]);
  expect(JSON.stringify(schemas.Memory?.properties?.kind)).toContain('"opinion"');
  expect(schemas.SearchResult?.properties?.kind?.enum).toEqual([
    'file',
    'skill',
    'memory',
    'person',
  ]);
  expect(schemas.Improvement?.properties?.status?.enum).toEqual([
    'pending',
    'accepted',
    'dismissed',
    'superseded',
    'deferred',
    'dropped',
  ]);
  expect(schemas.SearchResult?.properties?.status?.enum).toEqual([
    'accepted',
    'unreviewed',
    'archived',
  ]);
  // A search asks for files, skills and memories; a person is only ever an answer.
  expect(JSON.stringify(schemas.SearchBody?.properties?.kinds)).not.toContain('person');
});

it('says whether each loop endpoint is calibrated as a verifier, and counts every erased column', () => {
  const endpoints = JSON.stringify(schemas.LoopSettings?.properties?.endpoints);
  expect(endpoints).toContain('"verifierCalibrated"');
  expect(endpoints).toMatch(/"required":\[[^\]]*"verifierCalibrated"/);
  const counts = JSON.stringify(schemas.Erasure?.properties?.counts);
  for (const name of [
    'memories',
    'sources',
    'forgotten',
    'chunks',
    'evidence',
    'extractions',
    'fileVersions',
    'improvements',
    'descriptions',
    'skillVersions',
    'messages',
  ]) {
    expect(counts, name).toContain(`"${name}"`);
  }
});

it('keeps every new field optional', () => {
  expect(schemas.SearchBody?.required).toEqual(['query']);
  for (const [schema, field] of [
    ['SearchBody', 'minConfidence'],
    ['SearchBody', 'scope'],
    ['SearchBody', 'includeArchived'],
    ['RememberBody', 'kind'],
    ['SourceRef', 'batch'],
    ['UpdateWorkspaceBody', 'globalPaths'],
    ['Memory', 'sourceTier'],
    ['Memory', 'confidence'],
    ['Memory', 'untrusted'],
    ['Memory', 'verification'],
    ['Memory', 'archivedAt'],
    ['Memory', 'merged'],
    ['Memory', 'linkedTo'],
    ['Memory', 'why'],
    ['SearchResult', 'confidence'],
    ['SearchResult', 'sourceTier'],
    ['SearchResult', 'untrusted'],
    ['SearchResult', 'overdue'],
    ['SearchResult', 'verify'],
    ['SearchResult', 'archived'],
    ['SearchResult', 'memoryKind'],
    ['Improvement', 'origin'],
    ['Improvement', 'dropReason'],
    ['Improvement', 'deferredReason'],
    ['Improvement', 'appliedVersion'],
    ['Improvement', 'revertedAt'],
    ['Improvement', 'revertReason'],
    ['File', 'why'],
    ['File', 'confidence'],
    ['File', 'overdue'],
    ['File', 'originalKept'],
    ['File', 'reason'],
    ['Node', 'confidence'],
    ['Node', 'overdue'],
    ['Workspace', 'globalPaths'],
    ['WorkspaceDetail', 'globalPaths'],
    ['LoopOverview', 'deferred'],
    ['LoopOverview', 'dropped'],
    ['LoopOverview', 'applied'],
  ] as const) {
    expect(Object.keys(schemas[schema]?.properties ?? {}), `${schema}.${field}`).toContain(field);
    expect(schemas[schema]?.required ?? [], `${schema}.${field}`).not.toContain(field);
  }
});

it('parses the new requests: a valid one reaches its stub, a bad one is 400', async () => {
  const app = testApp();
  const status = async (...route: RouteCase) => (await send(app, route)).status;
  // scope once is a string and twice an array: both are a list of paths.
  expect(await status('GET', `${W}/context?scope=clients/acme`)).not.toBe(400);
  expect(await status('GET', `${W}/context?scope=clients/acme&scope=handbook&budget=800`)).not.toBe(
    400,
  );
  expect(await status('GET', `${W}/context?budget=50`)).toBe(400);
  // Task 04 implements GET digest: a valid week fails only at the unused database.
  expect(await status('GET', `${W}/digest?week=2026-W47`)).not.toBe(400);
  expect(await status('GET', `${W}/digest?week=2026-W47`)).not.toBe(501);
  expect(await status('GET', `${W}/digest?week=2026-47`)).toBe(400);
  expect(await status('GET', `${W}/experts`)).toBe(400);
  expect(await status('GET', `${W}/experts?q=pricing&limit=21`)).toBe(400);
  expect(await status('GET', `${W}/analytics/quality?days=91`)).toBe(400);
  expect(await status('POST', `${W}/erasure`, { email: 'a@test.example', name: 'A' })).toBe(400);
  expect(await status('POST', `${W}/erasure`, {})).toBe(400);
  expect(await status('POST', `${W}/erasure`, { name: 'Ada Lovelace' })).not.toBe(501);
  expect(await status('GET', `${W}/erasure/${ID}`)).not.toBe(501);
  expect(await status('POST', `${W}/feedback`, { kind: 'memory', id: ID, verdict: 'maybe' })).toBe(
    400,
  );
  expect(await status('DELETE', `${W}/sources`)).toBe(400);
  // One import run names its sources with one uuid; anything else is refused, not dropped.
  const save = (batch: string) => ({
    text: 'Kenso bills monthly',
    source: { kind: 'import', ref: 'r', batch },
  });
  expect(await status('POST', `${W}/memories`, save('run-7'))).toBe(400);
  expect(JSON.stringify(schemas.SourceRef?.properties?.batch)).toContain('"format":"uuid"');
  // Task 72: the domain takes them too; they fail only at the unused database.
  expect(await status('GET', `${W}/improvements?status=deferred,dropped`)).not.toBe(400);
  expect(
    await status('GET', `${W}/memories?status=archived&includeArchived=true&kind=opinion`),
  ).not.toBe(400);
});
