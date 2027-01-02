import { createRoute } from '@hono/zod-openapi';
import { createTranscriptionToken, getCaptureConfig } from '@onebrain/domain';
import { CaptureConfigSchema, TranscriptionTokenSchema } from '../schemas/capture.ts';
import { WorkspaceParams } from '../schemas/common.ts';
import {
  type AppDeps,
  callerOf,
  errors,
  json,
  limited,
  newRouter,
  security,
  ws,
} from './shared.ts';

/** What the One Brain app for Mac asks: where its captures land, and a token to transcribe with. */
export function captureRoutes({ ctx }: AppDeps) {
  const router = newRouter();

  router.openapi(
    createRoute({
      method: 'get',
      path: ws('/capture/config'),
      operationId: 'getCaptureConfig',
      security,
      request: { params: WorkspaceParams },
      responses: {
        200: json(
          CaptureConfigSchema,
          'Where a session from this caller lands, the largest source, and whether transcription is set up',
        ),
        ...errors,
      },
    }),
    async (c) => c.json(await getCaptureConfig(ctx, callerOf(c)), 200),
  );

  router.openapi(
    createRoute({
      method: 'post',
      path: ws('/transcription/token'),
      operationId: 'createTranscriptionToken',
      description:
        'A Deepgram token that lives at most 600 seconds, for one prerecorded transcription the One Brain app sends straight to Deepgram. A person in the workspace only; an agent key gets 403. 404 when this server has no DEEPGRAM_API_KEY. 503 busy when Deepgram does not answer.',
      security,
      request: { params: WorkspaceParams },
      responses: {
        200: json(TranscriptionTokenSchema, 'A Deepgram token for one transcription'),
        ...errors,
        ...limited,
      },
    }),
    async (c) => c.json(await createTranscriptionToken(ctx, callerOf(c)), 200),
  );

  return router;
}
