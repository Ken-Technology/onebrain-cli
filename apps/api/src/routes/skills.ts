import { createRoute, z } from '@hono/zod-openapi';
import {
  exportSkill,
  getSkill,
  getSkillRelease,
  listSkillReleases,
  listSkills,
  publishSkill,
  restoreSkillRelease,
} from '@onebrain/domain';
import { ErrorSchema, WorkspaceParams } from '../schemas/common.ts';
import {
  PublishSkillBody,
  SkillDetailSchema,
  SkillParams,
  SkillReleaseDetailSchema,
  SkillReleaseParams,
  SkillReleaseSchema,
  SkillSchema,
} from '../schemas/content.ts';
import {
  type AppDeps,
  body,
  callerOf,
  conflict,
  errors,
  json,
  limited,
  newRouter,
  security,
  tooLarge,
  untrusted,
  ws,
} from './shared.ts';

/** Skills: list, read with their files, publish, releases, and export as a zip. */
export function skillsRoutes({ ctx }: AppDeps) {
  const router = newRouter();

  router.openapi(
    createRoute({
      method: 'get',
      path: ws('/skills'),
      operationId: 'listSkills',
      security,
      request: { params: WorkspaceParams },
      responses: { 200: json(z.object({ data: z.array(SkillSchema) }), 'The skills'), ...errors },
    }),
    async (c) => c.json(await listSkills(ctx, callerOf(c)), 200),
  );

  router.openapi(
    createRoute({
      method: 'get',
      path: ws('/skills/{name}'),
      operationId: 'getSkill',
      security,
      request: { params: SkillParams },
      responses: { 200: json(SkillDetailSchema, 'The skill and its files'), ...errors },
    }),
    async (c) => c.json(await getSkill(ctx, callerOf(c), { name: c.req.valid('param').name }), 200),
  );

  router.openapi(
    createRoute({
      method: 'get',
      path: ws('/skills/{name}/export'),
      operationId: 'exportSkill',
      security,
      request: { params: SkillParams },
      responses: {
        200: {
          description: 'The skill folder as a zip',
          content: { 'application/zip': { schema: z.string().openapi({ format: 'binary' }) } },
        },
        ...errors,
      },
    }),
    async (c) => {
      const zip = await exportSkill(ctx, callerOf(c), { name: c.req.valid('param').name });
      return new Response(zip.bytes, {
        headers: {
          'Content-Type': 'application/zip',
          'Content-Disposition': `attachment; filename="${zip.filename}"`,
        },
      });
    },
  );

  const published = z.object({ skill: SkillDetailSchema, release: SkillReleaseSchema });

  router.openapi(
    createRoute({
      method: 'put',
      path: ws('/skills/{name}/files'),
      operationId: 'publishSkill',
      security,
      request: {
        params: SkillParams,
        body: body(PublishSkillBody, 'Every changed file of the skill, written as one release'),
      },
      responses: {
        200: json(published, 'The skill and its new release'),
        ...errors,
        ...conflict,
        ...tooLarge,
        ...untrusted,
        ...limited,
      },
    }),
    async (c) => {
      const input = { name: c.req.valid('param').name, ...c.req.valid('json') };
      return c.json(await publishSkill(ctx, callerOf(c), input), 200);
    },
  );

  router.openapi(
    createRoute({
      method: 'get',
      path: ws('/skills/{name}/releases'),
      operationId: 'listSkillReleases',
      security,
      request: { params: SkillParams },
      responses: {
        200: json(z.object({ data: z.array(SkillReleaseSchema) }), 'Every release, newest first'),
        ...errors,
      },
    }),
    async (c) =>
      c.json(await listSkillReleases(ctx, callerOf(c), { name: c.req.valid('param').name }), 200),
  );

  router.openapi(
    createRoute({
      method: 'get',
      path: ws('/skills/{name}/releases/{version}'),
      operationId: 'getSkillRelease',
      security,
      request: { params: SkillReleaseParams },
      responses: { 200: json(SkillReleaseDetailSchema, 'The release with its files'), ...errors },
    }),
    async (c) => {
      const { name, version } = c.req.valid('param');
      return c.json(await getSkillRelease(ctx, callerOf(c), { name, version }), 200);
    },
  );

  router.openapi(
    createRoute({
      method: 'post',
      path: ws('/skills/{name}/releases/{version}/restore'),
      operationId: 'restoreSkillRelease',
      security,
      request: { params: SkillReleaseParams },
      responses: {
        200: json(published, 'The skill and the new release that brings the old one back'),
        ...errors,
        409: json(ErrorSchema, 'The skill changed while it was restored (conflict); try again'),
        ...limited,
      },
    }),
    async (c) => {
      const { name, version } = c.req.valid('param');
      return c.json(await restoreSkillRelease(ctx, callerOf(c), { name, version }), 200);
    },
  );

  return router;
}
