begin;

create extension if not exists pgtap with schema extensions;

select plan(41);

-- Review of 14 December 2026: the publisher gates on the public set
-- (20261214120000_public_set_quality_gate.sql). Every run below stages 500
-- candidates, so the older gates on staged totals always pass and only the
-- public-set gate decides.

insert into app_v2.application_code_eligibility (source_name, application_code, label, is_nearby_eligible)
values ('datafordeler-bbr-dar', '961', 'Gate fixture', true)
on conflict (source_name, application_code) do update set is_nearby_eligible = true;

-- A complete staged run, number p_no. Later numbers have later source snapshots.
create function pg_temp.gate_run(p_no integer) returns uuid
language sql as $$
  insert into app_v2.import_runs (
    id, source_name, status, publication_status, snapshot_at, source_scan_complete,
    records_seen, records_upserted, pages_fetched, last_successful_page, last_successful_cursor,
    bbr_fetched_count, bbr_eligible_count, dar_linked_count
  ) values (
    ('49000000-0000-0000-0000-' || lpad(p_no::text, 12, '0'))::uuid,
    'datafordeler-bbr-dar', 'failed', 'staging',
    now() + make_interval(mins => p_no), true, 500, 500, 1, 1, 'done', 500, 500, 500
  )
  returning id;
$$;

-- Candidates p_from..p_to of a run. The reference is p_prefix plus the number.
create function pg_temp.gate_stage(
  p_no integer, p_prefix text, p_from integer, p_to integer, p_capacity integer, p_code text
) returns void
language sql as $$
  insert into app_v2.import_shelter_candidates (
    import_run_id, source_name, canonical_source_reference,
    municipality_code, municipality_slug, municipality_name,
    slug, name, address_line1, postal_code, city, latitude, longitude,
    capacity, source_application_code, status
  )
  select
    ('49000000-0000-0000-0000-' || lpad(p_no::text, 12, '0'))::uuid,
    'datafordeler-bbr-dar', p_prefix || number,
    '9983', 'gate-test', 'Gate Test', 'gate-' || p_prefix || number,
    'Gate ' || number, 'Gatevej ' || p_prefix || number, '9983', 'Test', 55.6761, 12.5683,
    p_capacity, p_code, 'active'
  from generate_series(p_from, p_to) number;
$$;

-- Everything in this file happens at one now(). Snapshot retention keeps the
-- three newest publications by published_at, so give the ledger distinct
-- times: before each publication or rollback, the earlier ones age an hour.
create function pg_temp.gate_age_ledger() returns void
language sql as $$
  update app_v2.dataset_publications
  set published_at = published_at - interval '1 hour', created_at = created_at - interval '1 hour'
  where source_name = 'datafordeler-bbr-dar';
$$;

create function pg_temp.gate_publish(p_no integer) returns jsonb
language sql as $$
  select pg_temp.gate_age_ledger();
  select app_v2.retry_completed_datafordeler_publication_v1(
    ('49000000-0000-0000-0000-' || lpad(p_no::text, 12, '0'))::uuid);
$$;

create function pg_temp.gate_public_count() returns integer
language sql as $$
  select count(*)::integer
  from app_v2.shelter_public_v2 public_shelter
  join app_v2.shelters shelter on shelter.id = public_shelter.id
  where shelter.canonical_source_name = 'datafordeler-bbr-dar'
    and shelter.canonical_source_reference like 'gate-%';
$$;

create temp table gate_results (run_no integer primary key, result jsonb not null);

-- 0. Privileges.
select ok(
  not has_function_privilege('anon', 'app_v2.approve_public_set_drop_v1(text, integer)', 'execute')
  and not has_function_privilege('authenticated', 'app_v2.approve_public_set_drop_v1(text, integer)', 'execute')
  and has_function_privilege('service_role', 'app_v2.approve_public_set_drop_v1(text, integer)', 'execute'),
  'only the service role can approve a drop in the public set');
select ok(
  not has_table_privilege('anon', 'app_v2.public_set_gate_overrides', 'select')
  and not has_table_privilege('authenticated', 'app_v2.public_set_gate_overrides', 'select,insert,update,delete'),
  'the approvals are private');
select ok(
  (select relrowsecurity from pg_class where oid = 'app_v2.public_set_gate_overrides'::regclass),
  'the approvals table has row level security');
select ok(
  not has_function_privilege('service_role',
    'app_v2.publish_datafordeler_import_internal_v2(uuid, text, integer, integer, integer, text, timestamptz)', 'execute'),
  'the private publisher is still not callable directly');
select ok(
  (select not prosecdef and proconfig = array['search_path=""'] from pg_proc
   where oid = 'app_v2.publish_datafordeler_import_internal_v2(uuid, text, integer, integer, integer, text, timestamptz)'::regprocedure),
  'the private publisher keeps security invoker and an empty search_path');

-- 1. The very first publication: no public set to protect, the gate is off.
-- (Other tests leave nothing behind, so this source has no public rows here.)
select pg_temp.gate_run(1);
select pg_temp.gate_stage(1, 'gate-', 1, 500, 50, '961');
insert into gate_results select 1, pg_temp.gate_publish(1);
select is((select result->>'status' from gate_results where run_no = 1), 'published',
  'the first publication passes without a current public set');
select is(pg_temp.gate_public_count(), 500, 'all 500 registrations are public');
select is((select (result->'qualityMetrics'->>'publicCount')::integer from gate_results where run_no = 1), 500,
  'the metrics report the projected public count');

create temp table gate_fixture as
select (select id from app_v2.dataset_publications where is_current) as first_publication_id;

-- 2. The source returns the usage code as null: all older gates pass, the
-- public set would be empty. Rejected, live data untouched.
select pg_temp.gate_run(2);
select pg_temp.gate_stage(2, 'gate-', 1, 500, 50, null);
insert into gate_results select 2, pg_temp.gate_publish(2);
select is((select result->>'status' from gate_results where run_no = 2), 'rejected',
  'a run whose usage codes are all null is rejected');
select ok(
  (select result->'qualityGateReasons'->>0 like 'Kun 0 registreringer ville være offentlige%' from gate_results where run_no = 2)
  and (select jsonb_array_length(result->'qualityGateReasons') = 1 from gate_results where run_no = 2),
  'the only reason is the public-set gate, so every older gate passed');
select is(pg_temp.gate_public_count(), 500, 'the public set is untouched after the rejection');
select ok(
  (select status = 'failed' and publication_status = 'rejected' and quality_gate_passed = false
   from app_v2.import_runs where id = '49000000-0000-0000-0000-000000000002'),
  'the run ends as failed and rejected, like any other gate');
select is(
  (select count(*)::integer from app_v2.import_shelter_candidates
   where import_run_id = '49000000-0000-0000-0000-000000000002'), 0,
  'the rejected candidates are deleted');

-- 3. The usage code arrives in a new format that is not on the allowlist.
select pg_temp.gate_run(3);
select pg_temp.gate_stage(3, 'gate-', 1, 500, 50, 'BBR-961');
insert into gate_results select 3, pg_temp.gate_publish(3);
select is((select result->>'status' from gate_results where run_no = 3), 'rejected',
  'a run whose usage codes have an unknown format is rejected');

-- 4. The scan ends early: 20 public registrations are absent (limit 2 % = 10).
-- 20 new ones keep the totals and the public count up, so only the
-- missing-registrations rule can catch it.
select pg_temp.gate_run(4);
select pg_temp.gate_stage(4, 'gate-', 1, 480, 50, '961');
select pg_temp.gate_stage(4, 'gate-new-', 1, 20, 50, '961');
insert into gate_results select 4, pg_temp.gate_publish(4);
select is((select result->>'status' from gate_results where run_no = 4), 'rejected',
  'a run that loses 20 of 500 public registrations is rejected');
select ok(
  (select result->'qualityGateReasons'->>0 like '20 offentlige registreringer mangler i kilden%' from gate_results where run_no = 4)
  and (select jsonb_array_length(result->'qualityGateReasons') = 1 from gate_results where run_no = 4),
  'the reason names the missing registrations, and the public count rule passed');
select is(
  (select count(*)::integer from app_v2.shelters
   where canonical_source_reference like 'gate-%' and import_state = 'missing_from_source'), 0,
  'no registration was marked missing');

-- 5. Exactly 2 % missing is allowed. The projection must equal what the view
-- shows afterwards, also with an exclusion by reference, an exclusion by the
-- candidate's new address, a capacity override, a withheld registration and a
-- candidate below 40 places.
insert into app_v2.shelter_exclusions (canonical_source_name, canonical_source_reference, source, reason)
values ('datafordeler-bbr-dar', 'gate-1', 'manual', 'Ejeren har bedt om at få adressen fjernet');
insert into app_v2.shelter_exclusions (address_line1, postal_code, city, source, reason)
values ('Flyttet Gatevej 2', '9983', 'Test', 'manual', 'Ejeren har bedt om at få adressen fjernet');
insert into app_v2.shelter_overrides (shelter_id, capacity, reason)
select id, 60, 'Ejeren har dokumenteret 60 pladser' from app_v2.shelters where canonical_source_reference = 'gate-3';
update app_v2.shelters set publication_state = 'withheld' where canonical_source_reference = 'gate-4';
select is(pg_temp.gate_public_count(), 498, 'two registrations left the public set through moderation');

select pg_temp.gate_run(5);
select pg_temp.gate_stage(5, 'gate-', 1, 491, 50, '961');
select pg_temp.gate_stage(5, 'gate-new-', 1, 9, 50, '961');
update app_v2.import_shelter_candidates set address_line1 = 'Flyttet Gatevej 2'
where import_run_id = '49000000-0000-0000-0000-000000000005' and canonical_source_reference = 'gate-2';
update app_v2.import_shelter_candidates set capacity = 30
where import_run_id = '49000000-0000-0000-0000-000000000005'
  and canonical_source_reference in ('gate-3', 'gate-5');
select pg_temp.gate_age_ledger();
set local role service_role;
select is(
  app_v2.retry_completed_datafordeler_publication_v1('49000000-0000-0000-0000-000000000005')->>'status',
  'published', 'the importer''s role publishes a run that loses 9 of 498 public registrations');
reset role;
insert into gate_results
select 5, jsonb_build_object('qualityMetrics', quality_metrics)
from app_v2.import_runs where id = '49000000-0000-0000-0000-000000000005';
-- 500 candidates, minus gate-1 (excluded by reference), gate-2 (excluded by
-- its new address), gate-4 (withheld) and gate-5 (30 places). gate-3 has 30
-- places in BBR but an override of 60.
select is((select (result->'qualityMetrics'->>'publicCount')::integer from gate_results where run_no = 5), 496,
  'the projection applies exclusions, overrides, publication state and capacity');
select is(pg_temp.gate_public_count(),
  (select (result->'qualityMetrics'->>'publicCount')::integer from gate_results where run_no = 5),
  'the projected public count equals the public view after the publication');
select is((select (result->'qualityMetrics'->>'publicMissingCount')::integer from gate_results where run_no = 5), 9,
  'nine public registrations went missing (gate-492 to gate-500), exactly the 2 % allowed');
select is(
  (select (quality_metrics->>'previousPublicCount')::integer from app_v2.dataset_publications where is_current), 498,
  'the publication ledger keeps the public-set metrics');

-- 6. Capacities drop below 40 for 20 registrations: one registration is
-- missing, but the public set would shrink to 478 of 496 (minimum 482).
select pg_temp.gate_run(6);
select pg_temp.gate_stage(6, 'gate-', 1, 490, 50, '961');
select pg_temp.gate_stage(6, 'gate-new-', 1, 10, 50, '961');
update app_v2.import_shelter_candidates set capacity = 30
where import_run_id = '49000000-0000-0000-0000-000000000006'
  and canonical_source_reference in (select 'gate-' || n from generate_series(101, 120) n);
insert into gate_results select 6, pg_temp.gate_publish(6);
select is((select result->>'status' from gate_results where run_no = 6), 'rejected',
  'a run that keeps every registration but drops 20 below 40 places is rejected');
select is((select (result->'qualityMetrics'->>'minimumPublicCount')::integer from gate_results where run_no = 6), 482,
  'the minimum is 97 % of the current public count, rounded up');

-- 7. The manual override. An expired approval does nothing.
insert into app_v2.public_set_gate_overrides (reason, created_at, expires_at)
values ('Udløbet godkendelse fra i går', now() - interval '2 days', now() - interval '1 day');
select pg_temp.gate_run(7);
select pg_temp.gate_stage(7, 'gate-', 1, 490, 50, null);
select pg_temp.gate_stage(7, 'gate-new-', 1, 10, 50, null);
insert into gate_results select 7, pg_temp.gate_publish(7);
select is((select result->>'status' from gate_results where run_no = 7), 'rejected',
  'an expired approval does not lift the gate');

select throws_ok(
  $sql$ select app_v2.approve_public_set_drop_v1('kort') $sql$,
  'P0001', 'A reason of 10 to 500 characters is required', 'an approval needs a reason');
select throws_ok(
  $sql$ select app_v2.approve_public_set_drop_v1('BBR har udfaset anvendelseskoden', 500) $sql$,
  'P0001', 'An approval is valid for 1 to 72 hours', 'an approval cannot be open-ended');

set local role service_role;
select isnt(
  app_v2.approve_public_set_drop_v1('BBR har udfaset anvendelseskoden, bekræftet hos Datafordeler'), null,
  'the service role approves one publication');
reset role;

-- The approval does not lift the older gates, and a rejected run does not spend it.
select pg_temp.gate_run(8);
select pg_temp.gate_stage(8, 'gate-', 1, 490, 50, null);
select pg_temp.gate_stage(8, 'gate-new-', 1, 10, 50, null);
update app_v2.import_shelter_candidates set latitude = null, longitude = null
where import_run_id = '49000000-0000-0000-0000-000000000008';
insert into gate_results select 8, pg_temp.gate_publish(8);
select is((select result->>'status' from gate_results where run_no = 8), 'rejected',
  'an approved run is still rejected by the coordinate gate');
select is(
  (select count(*)::integer from app_v2.public_set_gate_overrides
   where consumed_at is null and expires_at > now()), 1,
  'the rejected run did not spend the approval');

select pg_temp.gate_run(9);
select pg_temp.gate_stage(9, 'gate-', 1, 490, 50, null);
select pg_temp.gate_stage(9, 'gate-new-', 1, 10, 50, null);
insert into gate_results select 9, pg_temp.gate_publish(9);
select is((select result->>'status' from gate_results where run_no = 9), 'published',
  'the approved run is published although the public set becomes empty');
select is(pg_temp.gate_public_count(), 0, 'the public set is empty, as approved');
select ok(
  (select consumed_at is not null and consumed_by_import_run_id = '49000000-0000-0000-0000-000000000009'
   from app_v2.public_set_gate_overrides where reason like 'BBR har udfaset%'),
  'the approval is spent by that run');
select ok(
  (select result->'qualityMetrics'->>'publicSetGateOverrideId' is not null
     and jsonb_array_length(result->'qualityMetrics'->'publicSetGateOverriddenReasons') = 1
   from gate_results where run_no = 9)
  and exists (
    select 1 from app_v2.audit_events
    where event_type = 'public_set_gate_overridden'
      and entity_id = '49000000-0000-0000-0000-000000000009'
  ),
  'the override is visible in the metrics and in the audit trail');

-- A second run needs its own approval, but with an empty public set there is
-- nothing to protect: the recovery import is not blocked.
select pg_temp.gate_run(10);
select pg_temp.gate_stage(10, 'gate-', 1, 490, 50, '961');
select pg_temp.gate_stage(10, 'gate-new-', 1, 10, 50, '961');
insert into gate_results select 10, pg_temp.gate_publish(10);
select is((select result->>'status' from gate_results where run_no = 10), 'published',
  'the import that brings the usage codes back is published');
select is(pg_temp.gate_public_count(), 498, 'the public set is back (all but the excluded gate-1 and the withheld gate-4)');

select pg_temp.gate_run(11);
select pg_temp.gate_stage(11, 'gate-', 1, 490, 50, null);
select pg_temp.gate_stage(11, 'gate-new-', 1, 10, 50, null);
insert into gate_results select 11, pg_temp.gate_publish(11);
select is((select result->>'status' from gate_results where run_no = 11), 'rejected',
  'the spent approval does not cover a later run');

-- 8. Rollback. Restoring the first publication marks the ten gate-new
-- registrations missing. The next normal import brings them back and passes:
-- the registrations a rollback set aside do not count against the import.
insert into auth.users (id, aud, role, email) values
  ('96000000-0000-4000-8000-000000000001', 'authenticated', 'authenticated', 'gate-owner@example.invalid');
insert into app_v2.moderator_accounts (auth_user_id, provider, provider_subject, provider_login, role)
values ('96000000-0000-4000-8000-000000000001', 'github', 'gate-owner', 'gate-owner', 'owner');

select pg_temp.gate_age_ledger();
select isnt(
  app_v2.rollback_dataset_publication_as_owner_v1(
    (select id from app_v2.dataset_publications
     where import_run_id = '49000000-0000-0000-0000-000000000005'),
    (select id from app_v2.moderator_accounts where provider_subject = 'gate-owner')),
  null, 'the owner rolls back to an earlier publication');
select pg_temp.gate_run(12);
select pg_temp.gate_stage(12, 'gate-', 1, 490, 50, '961');
select pg_temp.gate_stage(12, 'gate-new-', 1, 10, 50, '961');
insert into gate_results select 12, pg_temp.gate_publish(12);
select is((select result->>'status' from gate_results where run_no = 12), 'published',
  'the first import after a rollback passes the gate');
select is(pg_temp.gate_public_count(), 498, 'and the public set is complete again');

select * from finish();
rollback;
