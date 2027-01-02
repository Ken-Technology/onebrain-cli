import { createRoute, z } from '@hono/zod-openapi';
import { getStatus } from '@onebrain/domain';
import { WorkspaceParams } from '../schemas/common.ts';
import { type AppDeps, callerOf, errors, json, newRouter, security, ws } from './shared.ts';

const at = z.iso.datetime();
const count = z.number().int().min(0);

const StatusMachineSchema = z
  .object({
    id: z.uuid(),
    name: z.string(),
    person: z
      .string()
      .nullable()
      .openapi({ description: "Its person's email; null once they left the team" }),
    joinedAt: at.openapi({ description: 'When its newest key that still works was made' }),
    lastSeenAt: at.nullable().openapi({ description: 'When one of its keys was last used' }),
    lastCaptureAt: at
      .nullable()
      .openapi({ description: 'Its last capture, to the minute; null: none noted yet' }),
    isNew: z.boolean().openapi({ description: 'It joined in the last 14 days' }),
  })
  .openapi('StatusMachine');

const StatusSchema = z
  .object({
    ok: z.boolean().openapi({ description: 'Nothing needs a person' }),
    problems: z.array(z.string()).openapi({
      description:
        'What needs a person, the most urgent first, each a sentence that says what to do',
    }),
    machines: z.array(StatusMachineSchema).openapi({
      description:
        "The machines that act for the caller's person, every person's for an admin, the newest first. A machine whose keys all ended is not listed",
    }),
    backups: z
      .object({
        managed: z.boolean().openapi({
          description:
            "false: this server's backups are kept some other way (no BACKUP_STATUS_FILE), and none of these say anything",
        }),
        reportedAt: at.nullable().openapi({ description: 'When the backup service last wrote' }),
        lastFullAt: at.nullable().openapi({ description: 'The newest full copy that worked' }),
        lastFullOk: z.boolean().nullable().openapi({ description: 'How the last try ended' }),
        lastTestAt: at.nullable().openapi({ description: 'The last restore test that passed' }),
        lastTestOk: z.boolean().nullable().openapi({ description: 'How the last test ended' }),
        restoreTests: z.boolean().nullable().openapi({
          description: 'false: nothing on this server tests its backups. null: not known',
        }),
        failing: z.string().nullable().openapi({
          description:
            'What fails now, as the service names it; from a nightly job of the operator, a sentence',
        }),
        since: at.nullable(),
      })
      .optional()
      .openapi({ description: 'Admins who are people only' }),
    learning: z
      .object({
        enabled: z.boolean(),
        paused: z.enum(['cap', 'endpoint']).nullable(),
        pausedSince: at.nullable().openapi({ description: 'Since when it waits for its model' }),
        costCents: count.openapi({
          description: 'Spent this month (UTC), to the nearest cent; less than one cent is 1',
        }),
        capCents: count.nullable(),
      })
      .optional()
      .openapi({ description: 'Admins who are people only' }),
    sessions: z
      .object({
        waiting: count.openapi({
          description:
            'Sessions not sent to a model yet. Exact below 1,000, an estimate from there on',
        }),
        since: at.nullable().openapi({ description: 'When the oldest of them came' }),
      })
      .optional()
      .openapi({ description: 'Admins who are people only' }),
  })
  .openapi('Status');

/** One answer to "is it fine?": what the admin page's Status and onebrain status show. */
export function statusRoutes({ ctx }: AppDeps) {
  const router = newRouter();
  router.openapi(
    createRoute({
      method: 'get',
      path: ws('/status'),
      operationId: 'getStatus',
      security,
      request: { params: WorkspaceParams },
      responses: {
        200: json(StatusSchema, 'Whether anything needs a person, and what acts for the caller'),
        ...errors,
      },
    }),
    async (c) => c.json(await getStatus(ctx, callerOf(c)), 200),
  );
  return router;
}
