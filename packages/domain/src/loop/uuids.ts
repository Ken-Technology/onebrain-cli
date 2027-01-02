import { sql } from 'drizzle-orm';

/** Ids as one uuid[] parameter. They come from a job payload the queue checked, or from the database. */
export const uuids = (ids: readonly string[]) => sql`${`{${ids.join(',')}}`}::uuid[]`;
