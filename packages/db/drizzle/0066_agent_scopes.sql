ALTER TABLE "agent_keys" DROP CONSTRAINT "agent_keys_scopes_check";--> statement-breakpoint
-- NOT VALID, as 0041: the new list holds the old one, so every key there passes it, and a check of the whole table would hold its lock for nothing (migrate-guard.test.ts). New keys are checked from now on.
ALTER TABLE "agent_keys" ADD CONSTRAINT "agent_keys_scopes_check" CHECK ("scopes" <@ array['read', 'write', 'remember', 'agents:read', 'agents:control', 'agents:admin']) NOT VALID;
