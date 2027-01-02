import { z } from '@hono/zod-openapi';

export const CaptureConfigSchema = z
  .object({
    captureFolder: z.string().nullable().openapi({
      description:
        'The folder a session this caller sends with no folder lands in; null: it stays private to the caller',
    }),
    takesSessions: z.boolean().openapi({
      description:
        'false: the key of this caller may not save, or is paused, and every session it sends gets 403',
    }),
    onlyIn: z.string().nullable().openapi({
      description:
        "The folder this caller's key is limited to: a session that lands elsewhere gets 403, and so does a private one; null: no limit",
    }),
    sourceMaxBytes: z.number().int().openapi({
      description:
        'The largest session or upload this server stores, in UTF-8 bytes (SOURCE_MAX_BYTES)',
    }),
    transcription: z.boolean().openapi({
      description: 'Whether this server hands out transcription tokens (DEEPGRAM_API_KEY is set)',
    }),
    captureSessions: z.enum(['person', 'all']).openapi({
      description:
        'Which agent sessions a machine sends: person - only those a person drove; all - automated runs too',
    }),
    captureQuietMinutes: z.number().int().nullable().openapi({
      description:
        'How many minutes a session rests before a part of it goes up; null: 30 seconds, and at most 3 minutes after a line nobody sent yet',
    }),
  })
  .openapi('CaptureConfig');

export const TranscriptionTokenSchema = z
  .object({
    token: z
      .string()
      .openapi({ description: "Deepgram's short-lived token: Authorization: Bearer <token>" }),
    expiresAt: z.iso.datetime(),
    listenUrl: z.string().openapi({
      description: "Deepgram's prerecorded listen address with this server's query parameters",
    }),
  })
  .openapi('TranscriptionToken');
