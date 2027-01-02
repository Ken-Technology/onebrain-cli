-- Who may act on the board (DEV-32584). Safe to run again.
--
-- workspace_members.board_github is the address of the GitHub account a member may act on the board
-- with, null until an admin approves them (packages/domain/src/identity/board-people.ts, which stores
-- it in small letters). The board lets in whoever signs in at GitHub with an approved address, so one
-- address stands for one member of a workspace: a second member with it is refused here, whatever
-- the code above checks. Another workspace may approve the same address for its own member.
--
-- The column is Drizzle's (0071). Its index is here, as a migration builds none on a table that
-- exists (packages/db/test/migrate-guard.test.ts). Row security needs nothing new: workspace_members_app
-- (20-identity.sql) lets a member read their workspace's rows and only an admin write them, never a
-- key and never a board's token. The access.change event of a row says whether a member is approved
-- and never with which address (audit_access_change, 99-access-audit-ancestors.sql).
select onebrain_deploy.index($ddl$
create unique index if not exists workspace_members_board_github_idx
  on workspace_members (workspace_id, board_github) where board_github is not null
$ddl$);
