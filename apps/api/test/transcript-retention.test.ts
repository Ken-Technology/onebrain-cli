// Cloud task 26 (DEV-20381): PATCH /v1/workspaces/{workspace} takes transcriptRetentionDays, a
// whole number of days from 30 to 3,650 or null, and refuses anything else with the schema's 400.
import { expect, it } from 'vitest';
import { openApiInfo } from '../src/app.ts';
import { authed, send, testApp, W } from './helpers.ts';

it('answers 400 invalid_request for a keep time outside 30 to 3,650 whole days', async () => {
  const app = testApp();
  for (const days of [10, 29, 3651, 90.5, '180', 0]) {
    const response = await send(app, ['PATCH', W, { transcriptRetentionDays: days }], authed);
    expect([days, response.status]).toEqual([days, 400]);
    expect(await response.json()).toMatchObject({ error: { code: 'invalid_request' } });
  }
});

it('passes 30, 3,650 and null on to the domain', async () => {
  const app = testApp();
  // Each passes its schema and fails only at the unused database.
  for (const days of [30, 3650, null]) {
    const response = await send(app, ['PATCH', W, { transcriptRetentionDays: days }], authed);
    expect([400, 501], `${days}: ${response.status}`).not.toContain(response.status);
  }
});

it('declares the field in the PATCH body, optional, from 30 to 3,650', () => {
  const doc = testApp().getOpenAPI31Document(openApiInfo) as unknown as {
    components: {
      schemas: Record<string, { required?: string[]; properties: Record<string, unknown> }>;
    };
  };
  const body = doc.components.schemas.UpdateWorkspaceBody;
  expect(body?.required ?? []).not.toContain('transcriptRetentionDays');
  expect(body?.properties.transcriptRetentionDays).toMatchObject({ minimum: 30, maximum: 3650 });
});
