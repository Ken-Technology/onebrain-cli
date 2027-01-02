import { z } from '@hono/zod-openapi';
import { PathSchema } from './common.ts';

export const EmbeddingSettingsSchema = z
  .object({
    provider: z.enum(['local', 'remote']),
    endpoint: z.string().nullable(),
    model: z.string().nullable(),
    hasApiKey: z.boolean(),
    modelId: z.string(),
    reindexing: z.boolean(),
    allowedEndpoints: z.array(z.string()).openapi({
      description:
        "The endpoints this server's operator allows for remote. Choosing one sends it the text of every chunk in the workspace, private files and memories included, and every search query",
    }),
  })
  .openapi('EmbeddingSettings');

export const EmbeddingSettingsBody = z
  .discriminatedUnion('provider', [
    z.object({ provider: z.literal('local') }),
    z.object({
      provider: z.literal('remote'),
      endpoint: z.string().max(500).optional(),
      model: z.string().max(200).optional(),
      apiKey: z.string().min(1).max(500).nullable().optional(),
    }),
  ])
  .openapi('EmbeddingSettingsInput');

// The folder map (DEV-20545): where a workspace's new memories go.
const FolderMapEntrySchema = z.object({
  folder: PathSchema.openapi({ description: 'A shared folder, by path', example: 'engineering' }),
  description: z.string().min(1).max(300).openapi({
    description: 'One line on what goes there',
  }),
  repos: z.array(z.string().min(1).max(100)).max(50).openapi({
    description:
      'The repositories whose sessions belong there, by name (the last part of the git remote, lowercase). A repository is on one folder',
  }),
  similarity: z.boolean().openapi({
    description:
      'Whether similarity may route there. false: never by similarity, and a memory that looks like this folder goes to the landing folder instead of the next-best folder',
  }),
});

const FolderMapTuningFolderSchema = z.object({
  folder: z.string().openapi({ description: 'A folder of the map similarity may route to' }),
  held: z
    .number()
    .int()
    .openapi({ description: 'Its held-out memories the tuning read, both halves' }),
  pickable: z.boolean().openapi({
    description:
      'Similarity may pick it: it has at least 50 held-out memories in each half, and the floor and the margin the tuning passed at route at least 30 into it in each half. Otherwise a memory that looks like it lands',
  }),
  routedHere: z.number().int().openapi({
    description: 'Of the measuring half: how many the tuning routed into it',
  }),
  rightHere: z.number().int().openapi({
    description: 'Of those, how many are filed in it',
  }),
  routedAway: z.number().int().openapi({
    description: 'Of the measuring half: how many of its own the tuning routed to another folder',
  }),
});

export const FolderMapSchema = z
  .object({
    mapped: z.boolean().openapi({
      description: 'The workspace has a folder map. false: nothing is routed',
    }),
    landing: z.string().nullable().openapi({
      description:
        'Where a save lands when the router picks no folder, for the daily sweep to file. null: the workspace has no map (mapped false), or the caller may not see the landing folder',
    }),
    similarity: z.boolean().openapi({ description: "The admin's switch for the similarity step" }),
    entries: z.array(FolderMapEntrySchema).openapi({
      description: 'The folders of the map the caller may see, by path',
    }),
    tuning: z
      .object({
        on: z.boolean().openapi({
          description:
            'Similarity routing is on: the switch is on and the last tuning passed. It starts off, and every save of the map turns it off until the next tuning',
        }),
        passed: z.boolean().openapi({
          description:
            'The last tuning on the map as it is now passed: it found a floor and a margin, whatever the switch says',
        }),
        floor: z.number().nullable(),
        margin: z.number().nullable(),
        precision: z.number().nullable().openapi({
          description:
            'Of the held-out filed memories of the measuring half that the pick routed, the share it sent to the folder they are filed in. The pick is made on the other half at 0.97 or more, and is used only at 0.95 or more here',
        }),
        coverage: z.number().nullable().openapi({
          description: 'The share of the measuring half of the held-out memories the pick routed',
        }),
        sample: z.number().int().openapi({
          description: 'Held-out memories the tuning read, both halves: the newest 4,000 at most',
        }),
        routed: z.number().int().openapi({
          description: 'How many of the measuring half the pick routed',
        }),
        reason: z.string().nullable().openapi({
          description:
            "Why the last tuning did not pass: not_tuned, map_changed, erased (an erasure deleted memories or a line the profiles were built from; the next run tunes again), sample_too_small (under 1,000 held out), one_folder, folders_too_small (no folder with 50 held out in each half), too_few_routed (under 200 in a half), precision_below_target (under 0.97 on the picking half or 0.95 on the measuring half), folder_below_target (overall precise enough, but not what goes to one folder, or one folder's own), restricted_routed (a memory filed in or under a similarity-off folder would be routed) or restricted_unprofiled (a similarity-off folder whose description is not embedded yet). null once it passed",
        }),
        tunedAt: z.string().nullable(),
        folders: z.array(FolderMapTuningFolderSchema).openapi({
          description: 'Each folder of the map similarity may route to, with its own numbers',
        }),
      })
      .openapi({
        description:
          'What the last tuning of the similarity step found. Only a workspace admin who is a person reads its numbers, reason and folders; anyone else reads on, passed and tunedAt, with the rest null, 0 or empty',
      }),
    profilesAt: z.string().nullable().openapi({
      description: "When the worker last refreshed the folders' profiles",
    }),
    updatedAt: z.string().nullable(),
  })
  .openapi('FolderMap');

export const FolderMapBody = z
  .object({
    landing: PathSchema.openapi({
      description: 'The landing folder: a shared folder that exists',
      example: 'team',
    }),
    similarity: z.boolean().optional().openapi({
      description:
        'The switch for the similarity step. Left out: as it was, and off for a first map. On, it routes only once a tuning passed',
    }),
    entries: z.array(FolderMapEntrySchema).max(200),
  })
  .openapi('FolderMapInput');

export const FolderMapRefreshSchema = z
  .object({
    queued: z.boolean().openapi({
      description:
        'true: a run is queued. false: one already waits or runs, and its numbers come first',
    }),
  })
  .openapi('FolderMapRefresh');

export const FolderMapStatsQuery = z.object({
  since: z.iso.datetime({ offset: true }).optional().openapi({
    description: 'Count the memories the router took from this time. Left out: the last 30 days',
    example: '2026-12-01T00:00:00Z',
  }),
});

export const FolderMapStatsSchema = z
  .object({
    since: z.string(),
    routes: z
      .array(
        z.object({
          route: z.string().openapi({
            description:
              "repo, similarity or landing: the router picked the folder. stayed: it left a loop save in its source's folder",
          }),
          why: z.string().nullable().openapi({
            description:
              "Why one stayed: no_write (whom the session was captured for may write no folder it could pick), prefix (the posting key's path prefix holds none), readers (each would show it to someone who cannot read the session) or unknown (whom it was captured for, or the key's prefix, is unknown)",
          }),
          folder: z.string().nullable().openapi({
            description: 'The folder it went to or stayed in; null for a folder deleted since',
          }),
          memories: z.number().int(),
        }),
      )
      .openapi({
        description:
          'One line per route, why and folder, the most first. New memories only: a repeat that merged into a memory adds none',
      }),
  })
  .openapi('FolderMapStats');
