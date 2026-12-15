-- The country map RPC is no longer called, so the public can no longer call it.
--
-- get_country_map_features_public_v1 (20260821165231:17) reads and filters
-- every registration on each call, about 250 ms whatever the viewport. Since
-- #100 (30 November 2026) the app reads country_marker_public_v2 once per data
-- revision and computes cells and clusters itself
-- (src/lib/maps/country-map-features.ts). Checked on 14 December 2026: nothing
-- under src/, scripts/ or tools/ calls the function. The only mentions are a
-- comment in that file and the migration text test. anon and authenticated
-- could still run the full scan through PostgREST, 250 ms of database time per
-- request against a 3 second limit.
--
-- The function is NOT dropped. A rollback of the app to a build from before
-- #100 calls it again. To restore access for such a build, run:
--
--   grant execute on function app_v2.get_country_map_features_public_v1(
--     double precision, double precision, double precision, double precision,
--     integer, integer
--   ) to anon, authenticated;
--
-- service_role keeps its grant. Drop the function, and with it the index
-- app_v2_shelters_country_map_bounds_idx, once a rollback past #100 is out of
-- the question. That is an owner decision and is not taken here.

revoke execute on function app_v2.get_country_map_features_public_v1(
  double precision, double precision, double precision, double precision,
  integer, integer
) from public, anon, authenticated;

comment on function app_v2.get_country_map_features_public_v1(
  double precision, double precision, double precision, double precision,
  integer, integer
) is
'Retired 14 December 2026: the app has not called it since #100. Execute is revoked from anon and authenticated, service_role only. Kept so that an app rollback past #100 can be supported by granting execute again.';
