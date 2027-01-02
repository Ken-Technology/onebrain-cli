// Cloud (DEV-20381): what a transcript's summary holds (spec 7.2) and where its body lives in the
// file store (task graph decision 3). The summary is stored encrypted in source_items.summary_enc.
import { z } from 'zod';

export const sourceSummarySchema = z.strictObject({
  title: z.string().min(1).max(200),
  text: z.string().min(1).max(1500),
  refs: z.array(z.string().min(1).max(300)).max(50),
});
export type SourceSummary = z.infer<typeof sourceSummarySchema>;
/** The FileStore key of a transcript's body. */
export const transcriptKey = (workspaceId: string, blob: string): string =>
  `${workspaceId}/${blob}`;
