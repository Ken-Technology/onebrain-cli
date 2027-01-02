-- The worker changes only what a finished re-embed changes (embeddings/reembed.ts: reindexing and
-- updated_at). 60-embedding-settings.sql's worker policy covers every command and leaves it update
-- on the whole row, so a worker bug could rewrite a workspace's endpoint, model or key. Revoking the
-- table's update also drops any column grant, so this file is safe to run again.
revoke update on embedding_settings from onebrain_worker;
grant update (reindexing, updated_at) on embedding_settings to onebrain_worker;
