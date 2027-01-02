import { createRoute, z } from '@hono/zod-openapi';
import {
  activateRule,
  changeAudience,
  createRule,
  getPreview,
  listRules,
  overruleMemory,
  removeRule,
  startPreview,
} from '@onebrain/domain';
import {
  AccessRuleAudienceBody,
  AccessRulePreviewSchema,
  AccessRuleSchema,
  CreateAccessRuleBody,
  OverruleMemoryAccessBody,
  RemovedAccessRuleSchema,
} from '../schemas/admin.ts';
import { ErrorSchema, IdParams, WorkspaceParams } from '../schemas/common.ts';
import {
  type AppDeps,
  body,
  callerOf,
  errors,
  json,
  limited,
  newRouter,
  security,
  ws,
} from './shared.ts';

const ADMINS = 'For a workspace admin who is a person: anyone else, and every agent key, gets 403';
/** What changes who sees something: requirePage (packages/domain/src/identity/invites.ts). */
const ON_PAGE = `${ADMINS}. So does an admin anywhere but in the browser they are signed in with: a login of the CLI, or the token of an AI client or another app, changes no rule`;

/**
 * The access rules (DEV-32617): an admin's sentence and the people and groups who may see what it
 * covers. A rule says that something is hidden, so every route here is for admins who are people,
 * but for the last: whom a memory came from decides about that one too (DEV-32618), and the person of
 * the team agent it came from (DEV-32676).
 */
export function accessRulesRoutes({ ctx }: AppDeps) {
  const router = newRouter();

  router.openapi(
    createRoute({
      method: 'get',
      path: ws('/access-rules'),
      operationId: 'listAccessRules',
      description: `The draft and the active access rules, oldest first. ${ADMINS}.`,
      security,
      request: { params: WorkspaceParams },
      responses: {
        200: json(z.object({ data: z.array(AccessRuleSchema) }), 'The rules'),
        ...errors,
      },
    }),
    async (c) => c.json({ data: await listRules(ctx, callerOf(c)) }, 200),
  );

  router.openapi(
    createRoute({
      method: 'post',
      path: ws('/access-rules'),
      operationId: 'createAccessRule',
      description: `Writes a rule as a draft: it changes nothing until it is switched on. The people and groups are taken from the two lists, never from the sentence. A new wording of an active rule is a new rule that names it in replaces. ${ON_PAGE}.`,
      security,
      request: {
        params: WorkspaceParams,
        body: body(CreateAccessRuleBody, 'The sentence, and at least one person or group'),
      },
      responses: {
        201: json(AccessRuleSchema, 'The draft'),
        ...errors,
        409: json(
          ErrorSchema,
          'The workspace already has 30 rules that are not removed, drafts included (conflict)',
        ),
      },
    }),
    async (c) => c.json(await createRule(ctx, callerOf(c), c.req.valid('json')), 201),
  );

  router.openapi(
    createRoute({
      method: 'put',
      path: ws('/access-rules/{id}/audience'),
      operationId: 'changeAccessRuleAudience',
      description: `Replaces the people and groups of a rule. On an active rule it holds from the next request on. ${ON_PAGE}.`,
      security,
      request: {
        params: IdParams,
        body: body(AccessRuleAudienceBody, 'The whole list: at least one person or group'),
      },
      responses: { 200: json(AccessRuleSchema, 'The rule as it is now'), ...errors },
    }),
    async (c) =>
      c.json(
        await changeAudience(ctx, callerOf(c), c.req.valid('param').id, c.req.valid('json')),
        200,
      ),
  );

  router.openapi(
    createRoute({
      method: 'delete',
      path: ws('/access-rules/{id}'),
      operationId: 'removeAccessRule',
      description: `Removes a rule for good: it never comes back. What only an active rule hid opens to whoever reads the folder it is in; ask GET access-rules/{id}/preview first what that would be. ${ON_PAGE}.`,
      security,
      request: { params: IdParams },
      responses: { 200: json(RemovedAccessRuleSchema, 'Removed'), ...errors },
    }),
    async (c) => c.json(await removeRule(ctx, callerOf(c), c.req.valid('param').id), 200),
  );

  router.openapi(
    createRoute({
      method: 'post',
      path: ws('/access-rules/{id}/preview'),
      operationId: 'startAccessRulePreview',
      description: `Starts the look at old memories for a draft, the ones nearest to the rule first, for GET access-rules/{id}/preview to answer from. Sent again after it was done, it looks for what came since, and at a new random sample. An active rule needs none. ${ADMINS}.`,
      security,
      request: { params: IdParams },
      responses: { 202: { description: 'Started' }, ...errors },
    }),
    async (c) => {
      await startPreview(ctx, callerOf(c), c.req.valid('param').id);
      return c.body(null, 202);
    },
  );

  router.openapi(
    createRoute({
      method: 'get',
      path: ws('/access-rules/{id}/preview'),
      operationId: 'getAccessRulePreview',
      description: `What switching a draft on would hide, or what removing a rule would open, and how far the look at old memories is: how much was looked at, how many the rule would hide so far, and whether more may follow. The numbers count memories the admin may not read; the examples are ones they read already. ${ADMINS}.`,
      security,
      request: { params: IdParams },
      responses: { 200: json(AccessRulePreviewSchema, 'The preview so far'), ...errors },
    }),
    async (c) => c.json(await getPreview(ctx, callerOf(c), c.req.valid('param').id), 200),
  );

  router.openapi(
    createRoute({
      method: 'post',
      path: ws('/access-rules/{id}/activate'),
      operationId: 'activateAccessRule',
      description: `Switches a draft on, once its preview has shown something (canActivate): the look at old memories need not be done. New memories are checked against it from now on. The old ones it covers show as before until they are hidden: those the preview found mostly within two minutes, and where it still looked, the rest as the look finds them, which may take hours. appliedAt is null until all of it is done. The rule it replaces, if it names one, holds until then and is removed after. 503 (busy) when memories were being saved for ten seconds without a gap: nothing was changed, send it again. ${ON_PAGE}.`,
      security,
      request: { params: IdParams },
      responses: {
        200: json(AccessRuleSchema, 'The rule, active'),
        ...errors,
        409: json(
          ErrorSchema,
          'Its preview has not shown anything yet, or another new wording of the same rule is being applied (conflict)',
        ),
      },
    }),
    async (c) => c.json(await activateRule(ctx, callerOf(c), c.req.valid('param').id), 200),
  );

  router.openapi(
    createRoute({
      method: 'put',
      path: ws('/memories/{id}/access'),
      operationId: 'overruleMemoryAccess',
      description:
        'Decides which rules cover one memory, instead of the model: none (open: true), or exactly those in ruleIds. For the person the memory came from, or the person an admin has picked for the team agent that saved it, who may choose only rules that let them see it, and for a workspace admin who sees it, who may choose any active rule. Anyone else, every agent, and that person themselves anywhere but in the browser they are signed in with (a login of the CLI, the token of an AI client or another app) gets the 404 of an unknown id. It holds for the rules that are active now: one that is switched on or reworded later is still checked for this memory and can cover it. Moving the memory into me/ and back to a shared folder ends it, and the memory is checked again.',
      security,
      request: {
        params: IdParams,
        body: body(OverruleMemoryAccessBody, 'open, or the rules that cover the memory'),
      },
      responses: {
        204: { description: 'Decided' },
        ...errors,
        409: json(
          ErrorSchema,
          'The same memory is already there for the same people, or this one changed meanwhile: then try again (conflict)',
        ),
        ...limited,
      },
    }),
    async (c) => {
      await overruleMemory(ctx, callerOf(c), c.req.valid('param').id, c.req.valid('json'));
      return c.body(null, 204);
    },
  );

  return router;
}
