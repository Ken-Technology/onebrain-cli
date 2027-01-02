-- "if not exists": where agent_messages is large, the column is added by hand before the deploy, with the
-- indexes that name it (packages/db/sql/433-agent-older-messages.sql, DEV-34665).
ALTER TABLE "agent_messages" ADD COLUMN IF NOT EXISTS "access_unsure_at" timestamp with time zone;
