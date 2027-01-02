-- verifier_calibrations (task 132): what the worker measured of each model endpoint as the
-- verifier (S-tier D8), so no person has to record a calibration. No tenant data: an endpoint's
-- name, its model id and numbers, the same for every workspace, so no workspace wall.
-- The loop records a row (calibrateVerifiers, on the loop's connection) and reads the newest at the
-- gate (isCalibrated); the API reads it for GET loop/settings (verifierCalibrated). Nobody changes
-- or deletes a row: the history stays, the newest counts. The worker's own connection needs none.
-- 0000's default privileges gave onebrain_app and onebrain_worker all four privileges on each new
-- table; this file takes back what they should not hold. It sorts after 71-loop-role.sql, which
-- starts by revoking everything from onebrain_loop. Safe to run again.
select onebrain_deploy.row_security('verifier_calibrations');

revoke all on verifier_calibrations from onebrain_app, onebrain_worker, onebrain_loop;
grant select on verifier_calibrations to onebrain_app;
grant select, insert on verifier_calibrations to onebrain_loop;

select onebrain_deploy.policy('verifier_calibrations', 'verifier_calibrations_app', $ddl$
create policy verifier_calibrations_app on verifier_calibrations for select to onebrain_app
  using (true)
$ddl$);
select onebrain_deploy.policy('verifier_calibrations', 'verifier_calibrations_loop_read', $ddl$
create policy verifier_calibrations_loop_read on verifier_calibrations for select to onebrain_loop
  using (true)
$ddl$);
select onebrain_deploy.policy('verifier_calibrations', 'verifier_calibrations_loop_insert', $ddl$
create policy verifier_calibrations_loop_insert on verifier_calibrations for insert to onebrain_loop
  with check (true)
$ddl$);
