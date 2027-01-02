ALTER TABLE "item_usage" ADD COLUMN "wrong_principals" uuid[] DEFAULT '{}'::uuid[] NOT NULL;--> statement-breakpoint
-- A row rolled up before this column: the readers who marked it wrong, from its feedback_wrong events. usage_events keeps them 90 days and is younger than that, so none is missed. An event not rolled up yet is named here and again by the rollup, which keeps each reader once.
UPDATE "item_usage" u SET "wrong_principals" = w.principals
  FROM (SELECT workspace_id, item_kind, item_id, (array_agg(DISTINCT principal_id))[1:50] AS principals
          FROM usage_events WHERE event = 'feedback_wrong'
         GROUP BY workspace_id, item_kind, item_id) w
 WHERE u.workspace_id = w.workspace_id AND u.item_kind = w.item_kind AND u.item_id = w.item_id;
