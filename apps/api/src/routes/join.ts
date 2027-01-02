import { readFileSync } from 'node:fs';
import { createRoute, z } from '@hono/zod-openapi';
import { builtInSignIn } from '@onebrain/core';
import type { Caller } from '@onebrain/db';
import {
  type Ctx,
  callerOfPerson,
  createDecideLink,
  currentWorkspaceSlug,
  DomainError,
  decideUrl,
  deviceFor,
  getDevice,
  join,
  revokeDevice,
} from '@onebrain/domain';
import type { Context } from 'hono';
import { noWorkspace } from '../mcp/caller.ts';
import { checkLinkRate } from '../rate-limit.ts';
import {
  type AppDeps,
  type AppEnv,
  body,
  errors,
  fail,
  json,
  limitedByAddress,
  newRouter,
  security,
} from './shared.ts';

/** The CLI of the commit this server was built from: the image holds apps/cli (Dockerfile). */
const CLI_VERSION: string = JSON.parse(
  readFileSync(new URL('../../../cli/package.json', import.meta.url), 'utf8'),
).version;

const machine = z.string().trim().min(1).max(200).openapi({
  description: "The machine's name, such as its host name. The agent is named <person>@<machine>",
  example: 'macbook',
});
const JoinBody = z
  .object({
    secret: z.string().max(200).openapi({ description: 'What the connect link has after its #' }),
    machine,
  })
  .openapi('JoinBody');
const CreateDeviceBody = z.object({ machine }).openapi('CreateDeviceBody');
const person = z.object({ name: z.string() });
const DeviceKeySchema = z
  .object({
    url: z.string().openapi({ description: "The server's address" }),
    workspace: z.string().openapi({ description: "The workspace's slug" }),
    key: z.string().openapi({ description: 'The key of this machine. Shown this once' }),
    agentId: z.uuid(),
    person,
  })
  .openapi('DeviceKey');
const DeviceSchema = z
  .object({
    workspace: z.string().openapi({ description: "The workspace's slug" }),
    agent: z.object({ id: z.uuid(), name: z.string() }),
    person: person.nullable().openapi({ description: 'null for an agent the workspace owns' }),
    cliVersion: z
      .string()
      .openapi({ description: 'The version of the onebrain command this server was built with' }),
  })
  .openapi('Device');

const DevicePageSchema = z
  .object({
    url: z.string().openapi({
      description:
        'What to open in a browser. With an expiresAt it signs in whoever opens it, once: show it to its person alone',
    }),
    expiresAt: z.iso.datetime().nullable().openapi({
      description:
        'When the link ends. null where people sign in at an issuer: the address is then no link',
    }),
  })
  .openapi('DevicePage');

/** Never kept by a cache: the answer carries a key, or a link that signs somebody in. */
const noStore = (c: Context<AppEnv>) => c.header('Cache-Control', 'no-store');

/**
 * POST /v1/join: an invite link's secret for a key of the machine's own, on a server with no
 * issuer. Mounted before the bearer check (app.ts): whoever joins has nothing to sign in with yet.
 */
export function joinRoutes({ ctx }: AppDeps) {
  const router = newRouter();
  // First, so with an issuer even a body of the wrong shape gets an unknown route's answer.
  if (!builtInSignIn(ctx.env)) {
    router.post('/v1/join', (c) => c.json(fail('not_found', 'No such route'), 404));
  }
  router.openapi(
    createRoute({
      method: 'post',
      path: '/v1/join',
      operationId: 'join',
      security: [],
      description:
        'Trades an invite link for a key of this machine, once. 404 invite_not_valid for every link that does not work. Unknown on a server whose people sign in at an issuer.',
      request: { body: body(JoinBody, "The link's secret and the machine's name") },
      responses: {
        200: json(DeviceKeySchema, 'The key, and whom it acts for'),
        ...errors,
        ...limitedByAddress,
      },
    }),
    async (c) => {
      checkLinkRate(c, 'POST /v1/join');
      noStore(c);
      return c.json(await join(ctx, c.req.valid('json')), 200);
    },
  );
  return router;
}

/** Who asks for a device key: a person comes with no workspace, so theirs is the current one. */
async function deviceCaller(ctx: Ctx, c: Context<AppEnv>): Promise<Caller> {
  const who = c.get('who');
  if ('workspaceId' in who) return who;
  const slug = await currentWorkspaceSlug(ctx, who);
  if (slug === null) throw new DomainError('not_found', noWorkspace('send this again'));
  return (await callerOfPerson(ctx, who.principalId, slug, who.via)) as Caller;
}

/** What a device key says about itself and how it ends, and a new one for a signed-in person. */
export function deviceRoutes({ ctx }: AppDeps) {
  const router = newRouter();

  router.openapi(
    createRoute({
      method: 'get',
      path: '/v1/device',
      operationId: 'getDevice',
      security,
      responses: { 200: json(DeviceSchema, 'The key that asks'), ...errors },
    }),
    async (c) => {
      const device = await getDevice(ctx, await deviceCaller(ctx, c));
      return c.json({ ...device, cliVersion: CLI_VERSION }, 200);
    },
  );

  router.openapi(
    createRoute({
      method: 'post',
      path: '/v1/device',
      operationId: 'createDevice',
      security,
      description:
        "A key for a machine of the person who asks, in their current workspace. A person's sign-in only, never an agent key.",
      request: { body: body(CreateDeviceBody, "The machine's name") },
      responses: { 201: json(DeviceKeySchema, 'The key, shown this once'), ...errors },
    }),
    async (c) => {
      const caller = await deviceCaller(ctx, c);
      noStore(c);
      return c.json(await deviceFor(ctx, caller, c.req.valid('json').machine), 201);
    },
  );

  router.openapi(
    createRoute({
      method: 'post',
      path: '/v1/device/page',
      operationId: 'openDevicePage',
      security,
      description:
        'The page where a person decides who may see what One Brain was not sure about (onebrain page). Without an issuer: a link for the person this machine acts for, which works once, for 15 minutes, and opens that page alone; 403 for a team agent, an app or a person without a machine. With an issuer: the address of the page, where people sign in.',
      responses: { 200: json(DevicePageSchema, 'The address to open'), ...errors },
    }),
    async (c) => {
      noStore(c);
      if (builtInSignIn(ctx.env)) {
        return c.json(await createDecideLink(ctx, await deviceCaller(ctx, c)), 200);
      }
      // Nothing of the team is read, so there is nothing to ask the domain, nor to log.
      const who = c.get('who');
      const workspace = 'workspaceId' in who ? who.workspaceSlug : null;
      return c.json({ url: decideUrl(ctx.env, workspace), expiresAt: null }, 200);
    },
  );

  router.openapi(
    createRoute({
      method: 'delete',
      path: '/v1/device',
      operationId: 'revokeDevice',
      security,
      responses: { 204: { description: 'The key that asked is revoked' }, ...errors },
    }),
    async (c) => {
      await revokeDevice(ctx, await deviceCaller(ctx, c));
      return c.body(null, 204);
    },
  );

  return router;
}
