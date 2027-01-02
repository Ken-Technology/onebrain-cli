/**
 * What pg_dump is told so that a dump holds nothing readable: the data alone, without the search
 * tables, the words of agents' messages, the web sessions and the schemas a migration makes again.
 */
export const DUMP_OPTIONS = [
  '--role=onebrain_owner',
  '--data-only',
  '--disable-triggers',
  '--lock-wait-timeout=5min',
  '--exclude-table-data=public.chunks',
  '--exclude-table-data=public.chunk_embeddings',
  '--exclude-table-data=public.folder_profiles',
  '--exclude-table-data=public.agent_message_words',
  '--exclude-table-data=public.web_sessions',
  '--exclude-table-data=public.web_session_credentials',
  '--exclude-schema=pgboss',
  '--exclude-schema=drizzle',
  '--exclude-schema=onebrain_deploy',
];
