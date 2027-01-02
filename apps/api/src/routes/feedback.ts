import { createRoute } from '@hono/zod-openapi';
import { giveFeedback } from '@onebrain/domain';
import { WorkspaceParams } from '../schemas/common.ts';
import { FeedbackBody } from '../schemas/stier.ts';
import {
  type AppDeps,
  body,
  callerOf,
  errors,
  limited,
  newRouter,
  security,
  ws,
} from './shared.ts';

/** An agent's verdict on what it was shown. */
export function feedbackRoutes({ ctx }: AppDeps) {
  const router = newRouter();

  router.openapi(
    createRoute({
      method: 'post',
      path: ws('/feedback'),
      operationId: 'giveFeedback',
      description:
        'Says whether a memory, file or skill the caller was shown was useful, wrong or not relevant. It moves the confidence of the item; it changes no text.',
      security,
      request: { params: WorkspaceParams, body: body(FeedbackBody, 'The item and the verdict') },
      responses: { 204: { description: 'Recorded' }, ...errors, ...limited },
    }),
    async (c) => {
      await giveFeedback(ctx, callerOf(c), c.req.valid('json'));
      return c.body(null, 204);
    },
  );

  return router;
}
