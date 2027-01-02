// Cloud task 03 (DEV-20381): the response fields declared ahead of the tasks that fill them.
import { expect, it } from 'vitest';
import { openApiInfo } from '../src/app.ts';
import { testApp } from './helpers.ts';

type Schema = { required?: string[]; properties?: Record<string, unknown>; allOf?: Schema[] };
const doc = testApp().getOpenAPI31Document(openApiInfo) as unknown as {
  components: { schemas: Record<string, Schema> };
  paths: Record<string, Record<string, { responses: Record<string, unknown> }>>;
};
const schemas = doc.components.schemas;

/** A component's own fields: SourceSchema.extend() writes them as allOf [Source, { ... }]. */
const own = (name: string): Schema => {
  const parts = schemas[name]?.allOf ?? [schemas[name] ?? {}];
  return {
    required: parts.flatMap((part) => part.required ?? []),
    properties: Object.assign({}, ...parts.map((part) => part.properties ?? {})),
  };
};

it('gives a source its summary and contentRemovedAt, required and nullable', () => {
  expect(schemas.SourceSummary?.required).toEqual(['title', 'text', 'refs']);
  for (const name of ['SourceDetail', 'SourceListItem']) {
    expect(own(name).required, name).toEqual(
      expect.arrayContaining(['summary', 'contentRemovedAt']),
    );
    expect(JSON.stringify(own(name).properties?.summary), name).toContain(
      '#/components/schemas/SourceSummary',
    );
    expect(JSON.stringify(own(name).properties?.contentRemovedAt), name).toContain('null');
  }
  expect(JSON.stringify(own('SourceDetail').properties?.excerpt)).toContain('null');
  expect(schemas.Source?.properties).not.toHaveProperty('summary');
  const list = doc.paths['/v1/workspaces/{workspace}/sources']?.get?.responses['200'];
  expect(JSON.stringify(list)).toContain('#/components/schemas/SourceListItem');
});

it('gives a workspace its keep time and the loop status its three transcript counts', () => {
  expect(schemas.WorkspaceDetail?.required).toContain('transcriptRetentionDays');
  expect(schemas.LoopStatus?.required).toContain('transcripts');
  const transcripts = schemas.LoopStatus?.properties?.transcripts as Schema;
  expect(transcripts.required).toEqual(['dueIn30Days', 'waitingForSummary', 'neverRead']);
});
