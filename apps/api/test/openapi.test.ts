import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { openApiInfo } from '../src/app.ts';
import { testApp } from './helpers.ts';

const P = '/v1/workspaces/{workspace}';
// Task 03 appends the admin routes to this list.
const ROUTES: [method: string, path: string, operationId: string][] = [
  ['get', `${P}/tree`, 'listTree'],
  ['post', `${P}/folders`, 'createFolder'],
  ['patch', `${P}/folders`, 'updateFolder'],
  ['delete', `${P}/nodes`, 'deleteNode'],
  ['get', `${P}/files`, 'getFile'],
  ['put', `${P}/files`, 'putFile'],
  ['get', `${P}/files/versions`, 'listVersions'],
  ['post', `${P}/files/restore`, 'restoreFile'],
  ['post', `${P}/memories`, 'remember'],
  ['get', `${P}/memories/{id}`, 'getMemory'],
  ['post', `${P}/memories/{id}/forget`, 'forget'],
  ['post', `${P}/search`, 'search'],
  ['get', `${P}/improvements`, 'listImprovements'],
  ['get', `${P}/improvements/{id}`, 'getImprovement'],
  ['post', `${P}/improvements/{id}/accept`, 'acceptImprovement'],
  ['post', `${P}/improvements/{id}/dismiss`, 'dismissImprovement'],
  ['get', `${P}/skills`, 'listSkills'],
  ['get', `${P}/skills/{name}`, 'getSkill'],
  ['get', `${P}/skills/{name}/export`, 'exportSkill'],
  ['post', `${P}/sources`, 'createSource'],
  ['delete', `${P}/sources/{id}`, 'deleteSource'],
  ['post', `${P}/nodes/move`, 'moveNode'],
  ['get', `${P}/memories`, 'listMemories'],
  ['post', `${P}/memories/{id}/accept`, 'acceptMemory'],
  ['post', `${P}/memories/{id}/reject`, 'rejectMemory'],
  ['get', `${P}/sources`, 'listSources'],
  ['get', `${P}/sources/{id}`, 'getSource'],
  ['put', `${P}/skills/{name}/files`, 'publishSkill'],
  ['post', `${P}/skills/{name}/releases/{version}/restore`, 'restoreSkillRelease'],
  ['get', `${P}/skills/{name}/releases`, 'listSkillReleases'],
  ['get', `${P}/skills/{name}/releases/{version}`, 'getSkillRelease'],
  ['get', '/v1/me', 'getMe'],
  ['put', '/v1/me/workspace', 'setCurrentWorkspace'],
  ['post', '/v1/organizations', 'createOrganization'],
  ['post', '/v1/organizations/{organization}/workspaces', 'createWorkspace'],
  ['get', `${P}/members`, 'listMembers'],
  ['post', `${P}/members`, 'addMember'],
  ['delete', `${P}/members/{principalId}`, 'removeMember'],
  ['get', `${P}/groups`, 'listGroups'],
  ['post', `${P}/groups`, 'createGroup'],
  ['delete', `${P}/groups/{id}`, 'deleteGroup'],
  ['get', `${P}/groups/{id}/members`, 'listGroupMembers'],
  ['post', `${P}/groups/{id}/members`, 'addGroupMember'],
  ['delete', `${P}/groups/{id}/members/{principalId}`, 'removeGroupMember'],
  ['get', `${P}/agents`, 'listAgents'],
  ['post', `${P}/agents`, 'createAgent'],
  ['delete', `${P}/agents/{id}`, 'deleteAgent'],
  ['get', `${P}/agents/{id}/keys`, 'listKeys'],
  ['post', `${P}/agents/{id}/keys`, 'createKey'],
  ['delete', `${P}/agents/{id}/keys/{keyId}`, 'revokeKey'],
  ['get', `${P}/grants`, 'listGrants'],
  ['put', `${P}/grants`, 'putGrant'],
  ['delete', `${P}/grants`, 'deleteGrant'],
  ['get', `${P}/audit`, 'listAudit'],
  ['get', `${P}/audit/verify`, 'verifyAudit'],
  ['post', `${P}/key/revoke`, 'revokeWorkspaceKey'],
  ['get', `${P}/export`, 'exportWorkspace'],
  ['patch', P, 'updateWorkspace'],
  ['delete', P, 'deleteWorkspace'],
  ['get', `${P}/settings/embeddings`, 'getEmbeddingSettings'],
  ['put', `${P}/settings/embeddings`, 'putEmbeddingSettings'],
  ['get', `${P}/loop/settings`, 'getLoopSettings'],
  ['put', `${P}/loop/settings`, 'putLoopSettings'],
  ['get', `${P}/loop/status`, 'getLoopStatus'],
  ['post', `${P}/loop/run`, 'runLoop'],
  ['post', `${P}/loop/locks`, 'lockForLoop'],
  ['delete', `${P}/loop/locks`, 'unlockForLoop'],
  ['get', `${P}/readers`, 'listReaders'],
  ['get', `${P}/access/history`, 'listAccessHistory'],
  ['patch', `${P}/members/{principalId}`, 'updateMember'],
  ['post', `${P}/leave`, 'leaveWorkspace'],
  ['patch', '/v1/me', 'updateMe'],
  ['get', P, 'getWorkspace'],
  ['patch', `${P}/groups/{id}`, 'updateGroup'],
  ['patch', `${P}/agents/{id}`, 'updateAgent'],
  ['get', `${P}/keys`, 'listAllKeys'],
  ['get', `${P}/loop/overview`, 'getLoopOverview'],
  ['get', `${P}/loop/activity`, 'getLoopActivity'],
  ['get', `${P}/loop/locks`, 'listLoopLocks'],
  ['get', `${P}/loop/usage`, 'getLoopUsage'],
  ['get', `${P}/deleted`, 'listDeleted'],
  ['post', `${P}/deleted/restore`, 'restoreNode'],
  ['put', `${P}/files/original`, 'putOriginal'],
  ['get', `${P}/files/original`, 'getOriginal'],
  ['get', `${P}/tags`, 'listTags'],
  ['get', `${P}/reviewers`, 'listReviewers'],
  ['put', `${P}/reviewers`, 'putReviewer'],
  ['delete', `${P}/reviewers`, 'deleteReviewer'],
  ['get', `${P}/nodes/meta`, 'getNodeMeta'],
  ['patch', `${P}/nodes/meta`, 'updateNodeMeta'],
  ['post', `${P}/nodes/reviewed`, 'markReviewed'],
  ['get', `${P}/analytics/overview`, 'getAnalyticsOverview'],
  ['get', `${P}/analytics/files`, 'listFileActivity'],
  ['get', `${P}/analytics/file`, 'getFileActivity'],
  ['get', `${P}/analytics/review`, 'getReviewStats'],
  ['get', `${P}/analytics/people`, 'listPeopleActivity'],
  ['get', `${P}/analytics/skills`, 'listSkillActivity'],
  ['get', `${P}/analytics/skills/{name}`, 'getSkillActivity'],
  ['get', `${P}/graph`, 'getGraph'],
  ['get', `${P}/graph/memories`, 'listGraphMemories'],
  ['get', `${P}/capture/config`, 'getCaptureConfig'],
  ['post', `${P}/transcription/token`, 'createTranscriptionToken'],
  ['get', `${P}/context`, 'getContext'],
  ['get', `${P}/digest`, 'getDigest'],
  ['get', `${P}/experts`, 'findExperts'],
  ['post', `${P}/feedback`, 'giveFeedback'],
  ['post', `${P}/erasure`, 'requestErasure'],
  ['get', `${P}/erasure/{id}`, 'getErasure'],
  ['get', `${P}/analytics/quality`, 'getQuality'],
  ['post', `${P}/memories/{id}/restore`, 'restoreMemory'],
  ['delete', `${P}/sources`, 'deleteSourceBatch'],
  ['get', `${P}/memories/counts`, 'countMemories'],
  ['post', `${P}/memories/move`, 'moveMemories'],
  ['post', `${P}/memories/archive`, 'archiveMemories'],
  ['get', '/v1/device', 'getDevice'],
  ['post', '/v1/device', 'createDevice'],
  ['delete', '/v1/device', 'revokeDevice'],
  ['get', `${P}/access-rules`, 'listAccessRules'],
  ['post', `${P}/access-rules`, 'createAccessRule'],
  ['put', `${P}/access-rules/{id}/audience`, 'changeAccessRuleAudience'],
  ['delete', `${P}/access-rules/{id}`, 'removeAccessRule'],
  ['post', `${P}/access-rules/{id}/preview`, 'startAccessRulePreview'],
  ['get', `${P}/access-rules/{id}/preview`, 'getAccessRulePreview'],
  ['post', `${P}/access-rules/{id}/activate`, 'activateAccessRule'],
  ['put', `${P}/memories/{id}/access`, 'overruleMemoryAccess'],
  ['get', `${P}/status`, 'getStatus'],
  ['put', `${P}/agent-sessions`, 'putAgentSession'],
  ['get', `${P}/agent-sessions`, 'findAgentSessions'],
  ['post', `${P}/agent-messages`, 'sendAgentMessage'],
  ['get', `${P}/agent-messages`, 'listAgentMessages'],
  ['get', `${P}/agent-messages/waiting`, 'takeAgentMessages'],
  ['get', `${P}/agent-messages/line`, 'openAgentMessageLine'],
  ['post', `${P}/agent-messages/received`, 'receivedAgentMessages'],
  ['post', `${P}/agent-files`, 'touchAgentFile'],
  ['get', `${P}/agent-board`, 'getAgentBoard'],
  ['get', `${P}/agent-board/talks`, 'listAgentTalks'],
  ['get', `${P}/agent-board/talks/{talk}`, 'getAgentTalk'],
  ['put', `${P}/agent-board/talks/{talk}/mark`, 'markAgentTalk'],
  ['get', `${P}/agent-board/jobs`, 'listAgentJobs'],
  ['get', `${P}/agent-board/jobs/{job}`, 'getAgentJob'],
  ['get', `${P}/agent-board/jobs/{job}/notes`, 'listAgentJobNotes'],
  ['get', `${P}/agent-board/brief`, 'getAgentBrief'],
  ['post', `${P}/agent-board/search`, 'searchAgentMessages'],
  ['post', `${P}/agent-board/talks/{talk}/answer`, 'answerAgentTalk'],
];

it('lists every route with its operation id and bearer auth', () => {
  const doc = testApp().getOpenAPI31Document(openApiInfo) as unknown as {
    paths: Record<string, Record<string, { operationId?: string; security?: unknown }>>;
  };
  for (const [method, path, operationId] of ROUTES) {
    expect([path, method, doc.paths[path]?.[method]?.operationId]).toEqual([
      path,
      method,
      operationId,
    ]);
    expect(doc.paths[path]?.[method]?.security).toEqual([{ bearer: [] }]);
  }
});

it('keeps every component non-null and every defaulted body field optional in the SDK', () => {
  // The spec the SDK is generated from, as committed. A component typed ["object","null"] makes
  // it nullable everywhere it is used; a body field with a default is required in the SDK's types.
  const spec = JSON.parse(
    readFileSync(new URL('../../../packages/sdk/openapi.json', import.meta.url), 'utf8'),
  );
  const schemas: Record<string, { type?: unknown; required?: string[]; properties?: object }> =
    spec.components.schemas;
  expect(schemas.Node?.type).toBe('object');
  expect(schemas.SourceRef?.type).toBe('object');
  expect(Object.entries(schemas).filter(([, schema]) => Array.isArray(schema.type))).toEqual([]);
  expect(schemas.SearchBody?.required).not.toContain('limit');
  expect(schemas.SearchBody?.properties).toMatchObject({
    limit: expect.not.objectContaining({ default: 10 }),
  });
});

it('types decidedBy as nullable', () => {
  // A nullable allOf reads in the SDK as never null, and every pending change has none. Both the
  // document the API serves and the one the SDK is generated from, as committed.
  type Doc = {
    components: {
      schemas: Record<string, { properties: Record<string, Record<string, unknown>> }>;
    };
  };
  const served = testApp().getOpenAPI31Document(openApiInfo) as unknown as Doc;
  const committed: Doc = JSON.parse(
    readFileSync(new URL('../../../packages/sdk/openapi.json', import.meta.url), 'utf8'),
  );
  for (const doc of [served, committed]) {
    const decidedBy = doc.components.schemas.Improvement?.properties.decidedBy;
    expect(decidedBy?.anyOf).toContainEqual({ type: 'null' });
    expect(decidedBy).not.toHaveProperty('allOf');
  }
});

it('declares no 202 on a file or a skill write: nothing waits for review (DEV-32642)', () => {
  const doc = testApp().getOpenAPI31Document(openApiInfo);
  for (const path of ['files', 'skills/{name}/files']) {
    const put = doc.paths?.[`/v1/workspaces/{workspace}/${path}`]?.put;
    expect(put?.responses, path).toHaveProperty('200');
    expect(put?.responses, path).toHaveProperty('403');
    expect(put?.responses, path).not.toHaveProperty('202');
  }
  // Still taken, so that it is refused: a field the schema does not know is dropped unseen.
  const body = doc.components?.schemas?.PutFileBody;
  expect(body).toMatchObject({
    properties: { propose: { deprecated: true }, allowLargeDeletion: { type: 'boolean' } },
  });
});

it("takes parts on the read of a file, and not on the download of its original's bytes (DEV-35567)", () => {
  type Doc = {
    paths: Record<string, { get?: { parameters?: { name: string }[] } }>;
    components: { schemas: Record<string, { properties: Record<string, unknown> }> };
  };
  const served = testApp().getOpenAPI31Document(openApiInfo) as unknown as Doc;
  const committed: Doc = JSON.parse(
    readFileSync(new URL('../../../packages/sdk/openapi.json', import.meta.url), 'utf8'),
  );
  for (const doc of [served, committed]) {
    const taken = (path: string) =>
      (doc.paths[`${P}/${path}`]?.get?.parameters ?? []).map((parameter) => parameter.name);
    expect(taken('files')).toEqual(['workspace', 'path', 'version', 'parts']);
    expect(taken('files/original')).toEqual(['workspace', 'path', 'version']);
    // A search result names them as text, and a read says which of how many it holds.
    expect(doc.components.schemas.SearchResult?.properties.parts).toMatchObject({
      type: 'string',
    });
    expect(doc.components.schemas.File?.properties.parts).toMatchObject({
      type: 'object',
      required: ['shown', 'of'],
    });
  }
});

it('declares the zip of a skill export and the multipart upload', () => {
  const doc = JSON.stringify(testApp().getOpenAPI31Document(openApiInfo));
  expect(doc).toContain('application/zip');
  expect(doc).toContain('multipart/form-data');
});

it("declares the workspace export's 429 with the usual error and Retry-After", () => {
  const doc = testApp().getOpenAPI31Document(openApiInfo);
  const refused = doc.paths?.['/v1/workspaces/{workspace}/export']?.get?.responses?.['429'];
  expect(refused).toMatchObject({
    content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } },
    headers: { 'Retry-After': expect.any(Object) },
  });
});

it('gives a memory its kind and its evidence, and lets an accept come back without a file', () => {
  const spec = JSON.parse(
    readFileSync(new URL('../../../packages/sdk/openapi.json', import.meta.url), 'utf8'),
  );
  const schemas = spec.components.schemas;
  expect(schemas.Memory.required).toEqual(expect.arrayContaining(['kind', 'evidence']));
  expect(schemas.Memory.properties.evidence).toEqual({
    type: 'array',
    items: { $ref: '#/components/schemas/Evidence' },
  });
  expect(Object.keys(schemas.Evidence.properties).sort()).toEqual([
    'at',
    'quote',
    'sourceId',
    'sourceKind',
  ]);
  expect(Object.keys(schemas.LoopSettings.properties)).not.toContain('key');
  const accept = spec.paths['/v1/workspaces/{workspace}/improvements/{id}/accept'].post;
  const file = accept.responses['200'].content['application/json'].schema.properties.file;
  expect(file.anyOf).toEqual([{ $ref: '#/components/schemas/File' }, { type: 'null' }]);
});

it('gives an improvement its edits, each with the quotes beside it, as an optional field', () => {
  const spec = JSON.parse(
    readFileSync(new URL('../../../packages/sdk/openapi.json', import.meta.url), 'utf8'),
  );
  const schemas = spec.components.schemas;
  const detail = JSON.stringify(schemas.ImprovementDetail);
  expect(detail).toContain('"edits"');
  expect(detail).toContain('#/components/schemas/ImprovementEdit');
  expect(detail).not.toMatch(/"required":\[[^\]]*"edits"/);
  const edit = JSON.stringify(schemas.ImprovementEdit);
  expect(edit).toContain('#/components/schemas/EditQuote');
  expect(edit).toContain('"afterHeading"');
  expect(edit).not.toContain('"memories"');
  const quote = JSON.stringify(schemas.EditQuote);
  expect(quote).toContain('"memoryId"');
  expect(quote).toContain('#/components/schemas/Evidence');
  expect(Object.keys(schemas.Improvement.properties)).not.toContain('edits'); // the list is unchanged
});

it('gives audit/verify a reason when broken, what the anchors covered, and a 500 for a damaged anchor file', () => {
  const spec = JSON.parse(
    readFileSync(new URL('../../../packages/sdk/openapi.json', import.meta.url), 'utf8'),
  );
  const schemas = spec.components.schemas;
  const verification = schemas.AuditVerification;
  expect([...verification.required].sort()).toEqual(['anchors', 'status']);
  expect(verification.properties.reason.enum).toEqual(['chain', 'anchor']);
  expect(verification.properties.anchors.anyOf).toEqual([
    { $ref: '#/components/schemas/AuditAnchors' },
    { type: 'null' },
  ]);
  expect([...schemas.AuditAnchors.required].sort()).toEqual(['checked', 'lastAt', 'lastSeq']);
  const responses = spec.paths['/v1/workspaces/{workspace}/audit/verify'].get.responses;
  expect(responses['500'].content['application/json'].schema).toEqual({
    $ref: '#/components/schemas/Error',
  });
  // One check per workspace at a time (DEV-17154).
  expect(responses['409'].description).toContain('Another audit check of this workspace');
});

it('gives a node its owner, level, restricted and size as required fields', () => {
  const doc = testApp().getOpenAPI31Document(openApiInfo) as unknown as {
    components: {
      schemas: Record<string, { required: string[]; properties: Record<string, unknown> }>;
    };
  };
  const node = doc.components.schemas.Node;
  expect(node?.required).toEqual(
    expect.arrayContaining(['owner', 'level', 'restricted', 'sizeBytes']),
  );
  expect(node?.required).not.toContain('fileCount');
  expect(node?.properties.level).toMatchObject({ enum: ['view', 'edit', 'manage'] });
});

it('gives the tree a boolean flag, and keeps what a later task fills optional', () => {
  const doc = testApp().getOpenAPI31Document(openApiInfo) as unknown as {
    components: {
      schemas: Record<string, { required: string[]; properties: Record<string, unknown> }>;
    };
    paths: Record<
      string,
      { get: { parameters: { name: string; required: boolean; schema: unknown }[] } }
    >;
  };
  const flag = doc.paths['/v1/workspaces/{workspace}/tree']?.get.parameters.find(
    (parameter) => parameter.name === 'recursive',
  );
  expect(flag).toMatchObject({ required: false, schema: { type: 'boolean' } });
  expect(flag?.schema).not.toHaveProperty('enum');
  // What a later task fills is optional until then.
  for (const [schema, field] of [
    ['Node', 'fileCount'],
    ['File', 'sizeBytes'],
    ['FileVersion', 'improvementId'],
    ['Improvement', 'proposedByKind'],
    ['Improvement', 'askedBy'],
    ['Memory', 'decidedBy'],
    ['SearchResult', 'match'],
    ['Skill', 'level'],
  ] as const) {
    expect(Object.keys(doc.components.schemas[schema]?.properties ?? {}), schema).toContain(field);
    expect(doc.components.schemas[schema]?.required, schema).not.toContain(field);
  }
});

it('declares the admin shapes, and keeps what a later task fills optional', () => {
  const doc = testApp().getOpenAPI31Document(openApiInfo) as unknown as {
    components: {
      schemas: Record<string, { required?: string[]; properties: Record<string, unknown> }>;
    };
  };
  const schemas = doc.components.schemas;
  for (const name of [
    'Reader',
    'AccessEvent',
    'WorkspaceDetail',
    'WorkspaceKey',
    'LoopOverview',
    'LoopDay',
    'LoopLockEntry',
    'LoopUsageDay',
  ]) {
    expect(Object.keys(schemas), name).toContain(name);
  }
  expect(schemas.Reader?.required).toEqual(['principal', 'level', 'reasons']);
  expect(schemas.WorkspaceDetail?.required).toEqual([
    'id',
    'organizationId',
    'name',
    'slug',
    'captureFolder',
    'region',
    'memberCount',
    'role',
    'transcriptRetentionDays',
  ]);
  for (const [schema, field] of [
    ['Grant', 'createdAt'],
    ['Grant', 'addedBy'],
    ['Member', 'joined'],
    ['Member', 'orgRole'],
    ['Member', 'lastActiveAt'],
    ['Agent', 'description'],
  ] as const) {
    expect(Object.keys(schemas[schema]?.properties ?? {}), schema).toContain(field);
    expect(schemas[schema]?.required ?? [], schema).not.toContain(field);
  }
});

it('declares the 409 of a skill restore and of a move, and says what GET sources lists', () => {
  const doc = testApp().getOpenAPI31Document(openApiInfo) as unknown as {
    paths: Record<
      string,
      Record<
        string,
        {
          parameters: { name: string; schema: { maximum?: number } }[];
          responses: Record<string, { description: string; content?: unknown }>;
        }
      >
    >;
  };
  const error = { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } };
  const restore = doc.paths[`${P}/skills/{name}/releases/{version}/restore`]?.post;
  expect(restore?.responses['409']).toMatchObject({ content: error });
  expect(restore?.responses['409']?.description).toContain('conflict');
  const move = doc.paths[`${P}/nodes/move`]?.post;
  expect(move?.responses['409']).toMatchObject({ content: error });
  expect(move?.responses['409']?.description).toContain(
    'The target exists, or the move is too large to do in one request',
  );
  expect(doc.paths[`${P}/sources`]?.get?.responses['200']?.description).toMatch(
    /^The sources the caller may read/,
  );
  for (const [path, method] of [
    [`${P}/skills/{name}/releases/{version}`, 'get'],
    [`${P}/skills/{name}/releases/{version}/restore`, 'post'],
  ] as const) {
    const version = doc.paths[path]?.[method]?.parameters.find((p) => p.name === 'version');
    expect(version?.schema.maximum, path).toBe(2_147_483_647);
  }
  const cursorOf = (path: string) =>
    (
      doc.paths[path]?.get?.parameters.find((p) => p.name === 'cursor')?.schema as {
        maxLength?: number;
      }
    )?.maxLength;
  expect(cursorOf(`${P}/tree`)).toBe(2048);
  for (const list of ['improvements', 'memories', 'sources']) {
    expect([list, cursorOf(`${P}/${list}`)]).toEqual([list, 200]);
  }
});

it('declares the 409 of a group rename, and takes any slug when a workspace is picked', () => {
  const doc = testApp().getOpenAPI31Document(openApiInfo) as unknown as {
    paths: Record<
      string,
      Record<string, { responses: Record<string, { description: string; content?: unknown }> }>
    >;
    components: { schemas: Record<string, { properties: Record<string, { pattern?: string }> }> };
  };
  const renamed = doc.paths[`${P}/groups/{id}`]?.patch?.responses['409'];
  expect(renamed).toMatchObject({
    content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } },
  });
  expect(renamed?.description).toContain('conflict');
  // POST groups stays as it was: it declares no 409.
  expect(doc.paths[`${P}/groups`]?.post?.responses['409']).toBeUndefined();
  // Both bodies keep the slug's pattern in the document.
  const pattern = '^[a-z0-9][a-z0-9-]{1,62}$';
  expect(doc.components.schemas.SetCurrentWorkspaceBody?.properties.workspace?.pattern).toBe(
    pattern,
  );
  expect(doc.components.schemas.CreateWorkspaceBody?.properties.slug?.pattern).toBe(pattern);
});

it('declares an original as a form going in and as bytes coming out, and the refusals that say why', () => {
  type Op = {
    parameters?: { name: string; required: boolean }[];
    requestBody?: { content: Record<string, unknown> };
    responses: Record<string, { description: string; content?: Record<string, unknown> }>;
  };
  const doc = testApp().getOpenAPI31Document(openApiInfo) as unknown as {
    paths: Record<string, Record<string, Op>>;
    components: {
      schemas: Record<
        string,
        { required?: string[]; properties: Record<string, Record<string, unknown>> }
      >;
    };
  };
  const put = doc.paths[`${P}/files/original`]?.put;
  expect(Object.keys(put?.requestBody?.content ?? {})).toEqual(['multipart/form-data']);
  expect(Object.keys(put?.responses ?? {})).toEqual(
    expect.arrayContaining(['200', '400', '403', '404', '409', '413', '429', '503']),
  );
  expect(put?.responses['413']?.description).toContain('storage_full');
  const form = doc.components.schemas.PutOriginalBody;
  expect(form?.required).toEqual(['path', 'baseVersion', 'body', 'file']);
  expect(form?.properties.baseVersion).toMatchObject({ type: 'integer' });
  expect(form?.properties.file).toMatchObject({ type: 'string', format: 'binary' });
  const get = doc.paths[`${P}/files/original`]?.get;
  expect(Object.keys(get?.responses['200']?.content ?? {})).toEqual(['application/octet-stream']);
  expect(get?.responses['429']).toBeDefined();

  expect(doc.paths[`${P}/deleted/restore`]?.post?.responses['409']?.description).toContain(
    'path_taken',
  );
  expect(doc.paths[`${P}/reviewers`]?.put?.responses['409']?.description).toContain('cannot_write');
  expect(doc.paths[`${P}/improvements/{id}/accept`]?.post?.responses['403']?.description).toContain(
    'not_reviewer',
  );

  // The tree's three filters and the search's two are optional.
  const tree = doc.paths[`${P}/tree`]?.get?.parameters ?? [];
  for (const name of ['tag', 'sensitivity', 'review']) {
    expect(tree.find((parameter) => parameter.name === name)).toMatchObject({ required: false });
  }
  const search = doc.components.schemas.SearchBody;
  expect(search?.required).toEqual(['query']);
  expect(search?.properties.tags).toMatchObject({ type: 'array', maxItems: 10 });
  expect(doc.components.schemas.UpdateNodeMetaBody?.properties.tags).toMatchObject({
    maxItems: 20,
  });
  expect(doc.components.schemas.NodeMetaDetail?.properties.reviewBy).toMatchObject({
    format: 'date',
  });
});

it('declares the analytics and graph reads: who sees a name, the bounds of a graph, the memory a node returns', () => {
  type Op = {
    description?: string;
    parameters?: { name: string; required?: boolean; schema: Record<string, unknown> }[];
    responses: Record<string, { content?: Record<string, { schema: Record<string, unknown> }> }>;
  };
  const doc = testApp().getOpenAPI31Document(openApiInfo) as unknown as {
    paths: Record<string, Record<string, Op>>;
    components: {
      schemas: Record<string, { properties: Record<string, Record<string, unknown>> }>;
    };
  };
  const get = (route: string) => doc.paths[`${P}/${route}`]?.get;
  for (const route of [
    'analytics/overview',
    'analytics/files',
    'analytics/file',
    'analytics/review',
    'analytics/people',
    'analytics/skills',
    'analytics/skills/{name}',
  ]) {
    expect(Object.keys(get(route)?.responses ?? {}), route).toEqual(
      expect.arrayContaining(['200', '400', '401', '404', '429']),
    );
  }
  expect(get('analytics/file')?.description).toContain('workspace admin');
  expect(get('analytics/skills/{name}')?.description).toContain('workspace admin');
  expect(get('analytics/people')?.description).toContain('their own row');
  // people is a list or null, never left out.
  expect(doc.components.schemas.FileActivity?.properties.people).toMatchObject({
    type: ['array', 'null'],
  });
  expect(doc.components.schemas.SkillActivity?.properties.people).toMatchObject({
    type: ['array', 'null'],
  });

  const limit = (route: string) =>
    get(route)?.parameters?.find((parameter) => parameter.name === 'limit');
  expect(limit('graph')).toMatchObject({ required: false, schema: { minimum: 50, maximum: 1000 } });
  expect(limit('graph/memories')?.schema).toMatchObject({ minimum: 1, maximum: 50 });
  expect(limit('analytics/files')?.schema).toMatchObject({ minimum: 1, maximum: 100 });
  expect(limit('analytics/skills')?.schema).toMatchObject({ minimum: 1, maximum: 100 });
  const node = get('graph/memories')?.parameters?.find((parameter) => parameter.name === 'node');
  expect(node).toMatchObject({ required: true, schema: { format: 'uuid' } });
  expect(
    get('graph/memories')?.responses['200']?.content?.['application/json']?.schema,
  ).toMatchObject({
    properties: { data: { type: 'array', items: { $ref: '#/components/schemas/Memory' } } },
  });
  expect(doc.components.schemas.GraphEdge?.properties.kind).toMatchObject({
    enum: ['contains', 'related'],
  });
});
