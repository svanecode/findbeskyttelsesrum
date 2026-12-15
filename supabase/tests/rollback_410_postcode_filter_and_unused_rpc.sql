begin;

create extension if not exists pgtap with schema extensions;

select plan(30);

-- Review of 14 December 2026: postcode positions use one coordinate filter
-- (20261214120200), a rollback does not turn newer registrations into 410
-- (20261214120300), and the unused country map RPC is closed to the public
-- (20261214120400).

insert into app_v2.municipalities (id, code, slug, name)
values ('85000000-0000-0000-0000-000000000001', '9985', 'decemberfix-test-kommune', 'Decemberfix Test Kommune');

insert into app_v2.application_code_eligibility (source_name, application_code, label, is_nearby_eligible)
values ('datafordeler-bbr-dar', '985', 'December fixture', true)
on conflict (source_name, application_code) do update set is_nearby_eligible = true;

-- ---------------------------------------------------------------------------
-- 1. Postcode positions
-- ---------------------------------------------------------------------------
insert into app_v2.shelters (
  id, municipality_id, slug, name, address_line1, postal_code, city, latitude, longitude,
  capacity, status, summary, publication_state, import_state, source_application_code,
  canonical_source_name, canonical_source_reference
) values
  -- 9985: one registration with coordinates, one without.
  ('85000000-0000-0000-0000-000000000011', '85000000-0000-0000-0000-000000000001', 'x', 'Med',
   'Medvej 1', '9985', 'Testby', 56.300000, 10.300000, 200, 'active', 'Med', 'published', 'active', '985',
   'datafordeler-bbr-dar', 'dec-with'),
  ('85000000-0000-0000-0000-000000000012', '85000000-0000-0000-0000-000000000001', 'x', 'Uden',
   'Udenvej 2', '9985', 'Testby', null, null, 200, 'active', 'Uden', 'published', 'active', '985',
   'datafordeler-bbr-dar', 'dec-without'),
  -- 9986: one good point and one at 0, 0.
  ('85000000-0000-0000-0000-000000000013', '85000000-0000-0000-0000-000000000001', 'x', 'God',
   'Godvej 3', '9986', 'Testby', 56.400000, 10.400000, 200, 'active', 'God', 'published', 'active', '985',
   'datafordeler-bbr-dar', 'dec-good'),
  ('85000000-0000-0000-0000-000000000014', '85000000-0000-0000-0000-000000000001', 'x', 'Nul',
   'Nulvej 4', '9986', 'Testby', 0.000000, 0.000000, 200, 'active', 'Nul', 'published', 'active', '985',
   'datafordeler-bbr-dar', 'dec-zero'),
  -- 9987: only a point outside Denmark.
  ('85000000-0000-0000-0000-000000000015', '85000000-0000-0000-0000-000000000001', 'x', 'Ude',
   'Udevej 5', '9987', 'Testby', 48.850000, 2.350000, 200, 'active', 'Ude', 'published', 'active', '985',
   'datafordeler-bbr-dar', 'dec-abroad');
update app_v2.shelters
set publication_state = 'published', import_state = 'active', source_application_code = '985'
where id::text like '85000000-%';

select lives_ok(
  'select app_v2.refresh_postal_areas_from_registrations_v1()',
  'a registration at 0, 0 does not abort the postcode refresh');
select ok(
  (select latitude = 56.4 and longitude = 10.4 and position_source = 'registrations' and has_registrations
   from app_v2.postal_areas where postnr = '9986'),
  'the point outside Denmark is left out of the postcode''s average');
select ok(
  not exists (select 1 from app_v2.postal_areas where postnr = '9987' and latitude is not null),
  'a postcode whose only point is outside Denmark gets no position from it');
select ok(
  (select latitude = 56.3 and longitude = 10.3 and position_source = 'registrations'
   from app_v2.postal_areas where postnr = '9985'),
  'a postcode takes the position of its registration with coordinates');

-- The owner has the address with coordinates excluded. The other public
-- registration in the postcode has no coordinates.
insert into app_v2.shelter_exclusions (shelter_id, source, reason)
values ('85000000-0000-0000-0000-000000000011', 'manual', 'Ejeren har bedt om at få adressen fjernet');
select is(
  (select count(*)::integer from app_v2.shelter_public_v2 where postal_code = '9985'), 1,
  'the postcode still has a public registration');
select app_v2.refresh_postal_areas_from_registrations_v1();
select ok(
  (select latitude is null and longitude is null and position_source is null and not has_registrations
   from app_v2.postal_areas where postnr = '9985'),
  'the excluded address''s position is gone although a registration without coordinates remains');
select ok(
  not exists (select 1 from app_v2.postal_area_public_v1 where postnr = '9985'),
  'the public postcode list no longer shows the excluded position');
select app_v2.upsert_dar_postal_areas_v1(
  '[{"postnr":"9985","name":"Testby","latitude":56.35,"longitude":10.35,"municipality_codes":["9985"]}]'::jsonb
);
select ok(
  (select latitude = 56.35 and position_source = 'dar_address' from app_v2.postal_areas where postnr = '9985'),
  'DAR can fill the postcode in again');
select app_v2.refresh_postal_areas_from_registrations_v1();
select ok(
  (select latitude = 56.35 and position_source = 'dar_address' from app_v2.postal_areas where postnr = '9985'),
  'a later refresh keeps the DAR position');
select ok(
  not has_function_privilege('anon', 'app_v2.refresh_postal_areas_from_registrations_v1()', 'execute')
  and not has_function_privilege('authenticated', 'app_v2.refresh_postal_areas_from_registrations_v1()', 'execute')
  and has_function_privilege('service_role', 'app_v2.refresh_postal_areas_from_registrations_v1()', 'execute'),
  'the postcode refresh stays service-only');

-- ---------------------------------------------------------------------------
-- 2. Rollback and 410
-- ---------------------------------------------------------------------------
create function pg_temp.dec_run(p_no integer, p_count integer) returns uuid
language sql as $$
  insert into app_v2.import_runs (
    id, source_name, status, publication_status, snapshot_at, source_scan_complete,
    records_seen, records_upserted, pages_fetched, last_successful_page, last_successful_cursor,
    bbr_fetched_count, bbr_eligible_count, dar_linked_count
  ) values (
    ('4a000000-0000-0000-0000-' || lpad(p_no::text, 12, '0'))::uuid,
    'datafordeler-bbr-dar', 'failed', 'staging',
    now() + make_interval(mins => p_no), true, p_count, p_count, 1, 1, 'done', p_count, p_count, p_count
  )
  returning id;
$$;

create function pg_temp.dec_stage(p_no integer, p_prefix text, p_from integer, p_to integer) returns void
language sql as $$
  insert into app_v2.import_shelter_candidates (
    import_run_id, source_name, canonical_source_reference,
    municipality_code, municipality_slug, municipality_name,
    slug, name, address_line1, postal_code, city, latitude, longitude,
    capacity, source_application_code, status
  )
  select
    ('4a000000-0000-0000-0000-' || lpad(p_no::text, 12, '0'))::uuid,
    'datafordeler-bbr-dar', p_prefix || number,
    '9985', 'decemberfix-test-kommune', 'Decemberfix Test Kommune', 'dec-' || p_prefix || number,
    'Rul ' || number, 'Rulvej ' || p_prefix || number, '9988', 'Testby', 56.5, 10.5,
    50, '985', 'active'
  from generate_series(p_from, p_to) number;
$$;

-- Everything in this file happens at one now(). Snapshot retention keeps the
-- three newest publications by published_at, so give the ledger distinct
-- times: before each publication or rollback, the earlier ones age an hour.
create function pg_temp.dec_age_ledger() returns void
language sql as $$
  update app_v2.dataset_publications
  set published_at = published_at - interval '1 hour', created_at = created_at - interval '1 hour'
  where source_name = 'datafordeler-bbr-dar';
$$;

create function pg_temp.dec_publish(p_no integer) returns text
language sql as $$
  select pg_temp.dec_age_ledger();
  select app_v2.retry_completed_datafordeler_publication_v1(
    ('4a000000-0000-0000-0000-' || lpad(p_no::text, 12, '0'))::uuid)->>'status';
$$;

create function pg_temp.dec_slug_hash(p_reference text) returns text
language sql stable as $$
  select encode(sha256(convert_to(slug, 'UTF8')), 'hex')
  from app_v2.shelters
  where canonical_source_name = 'datafordeler-bbr-dar' and canonical_source_reference = p_reference;
$$;

-- The five postcode fixtures above belong to the source, so every run stages
-- them too (otherwise they would count as missing public registrations).
create function pg_temp.dec_stage_postcode_fixtures(p_no integer) returns void
language sql as $$
  insert into app_v2.import_shelter_candidates (
    import_run_id, source_name, canonical_source_reference,
    municipality_code, municipality_slug, municipality_name,
    slug, name, address_line1, postal_code, city, latitude, longitude,
    capacity, source_application_code, status
  )
  select
    ('4a000000-0000-0000-0000-' || lpad(p_no::text, 12, '0'))::uuid,
    'datafordeler-bbr-dar', shelter.canonical_source_reference,
    '9985', 'decemberfix-test-kommune', 'Decemberfix Test Kommune', shelter.slug,
    shelter.name, shelter.address_line1, shelter.postal_code, shelter.city, 56.5, 10.5,
    shelter.capacity, '985', 'active'
  from app_v2.shelters shelter
  where shelter.id::text like '85000000-%';
$$;

-- Run 1: 500 registrations. Run 2: number 500 has left BBR, "late-a" is new.
-- Run 3: "late-b" is new as well.
select pg_temp.dec_run(1, 505);
select pg_temp.dec_stage(1, 'roll-', 1, 500);
select pg_temp.dec_stage_postcode_fixtures(1);
select is(pg_temp.dec_publish(1), 'published', 'the first import publishes');

select pg_temp.dec_run(2, 505);
select pg_temp.dec_stage(2, 'roll-', 1, 499);
select pg_temp.dec_stage(2, 'late-a', 1, 1);
select pg_temp.dec_stage_postcode_fixtures(2);
select is(pg_temp.dec_publish(2), 'published', 'the second import publishes');

select pg_temp.dec_run(3, 506);
select pg_temp.dec_stage(3, 'roll-', 1, 499);
select pg_temp.dec_stage(3, 'late-a', 1, 1);
select pg_temp.dec_stage(3, 'late-b', 1, 1);
select pg_temp.dec_stage_postcode_fixtures(3);
select is(pg_temp.dec_publish(3), 'published', 'the third import publishes');

-- The publication itself put the registration BBR dropped on the 410 list.
select ok(
  exists (select 1 from app_v2.retired_shelter_path_hashes_v1() where path_hash = pg_temp.dec_slug_hash('roll-500')),
  'a publication adds the registration that left BBR to the 410 list without a manual refresh');
select ok(
  not exists (select 1 from app_v2.retired_shelter_path_hashes_v1() where path_hash = pg_temp.dec_slug_hash('late-b1')),
  'a public registration is not on the 410 list');

-- The owner goes back to the second publication.
insert into auth.users (id, aud, role, email) values
  ('97000000-0000-4000-8000-000000000001', 'authenticated', 'authenticated', 'december-owner@example.invalid');
insert into app_v2.moderator_accounts (auth_user_id, provider, provider_subject, provider_login, role)
values ('97000000-0000-4000-8000-000000000001', 'github', 'december-owner', 'december-owner', 'owner');

select pg_temp.dec_age_ledger();
select isnt(
  app_v2.rollback_dataset_publication_as_owner_v1(
    (select id from app_v2.dataset_publications where import_run_id = '4a000000-0000-0000-0000-000000000002'),
    (select id from app_v2.moderator_accounts where provider_subject = 'december-owner')),
  null, 'the owner rolls back to the second publication');

select is(
  (select import_state from app_v2.shelters where canonical_source_reference = 'late-b1'),
  'missing_from_source',
  'the registration imported after the restored dataset is set aside as missing');
-- What the rule changes: without it, this registration would be on the list.
select ok(
  not app_v2.is_shelter_excluded_v1((select id from app_v2.shelters where canonical_source_reference = 'late-b1'))
  and (select publication_state = 'published' and capacity >= 40 from app_v2.shelters where canonical_source_reference = 'late-b1'),
  'by the rules before this migration it would answer 410');
select ok(
  not exists (select 1 from app_v2.retired_shelter_path_hashes_v1() where path_hash = pg_temp.dec_slug_hash('late-b1')),
  'the registration the rollback set aside is not on the 410 list');
select is(
  (select count(*)::integer from app_v2.resolve_retired_shelter_v1(
    (select slug from app_v2.shelters where canonical_source_reference = 'late-b1'))),
  0, 'and the 410 page does not report it as removed from BBR');
select ok(
  exists (select 1 from app_v2.retired_shelter_path_hashes_v1() where path_hash = pg_temp.dec_slug_hash('roll-500')),
  'a registration that had already left BBR in the restored dataset still answers 410');
select is(
  (select count(*)::integer from app_v2.resolve_retired_shelter_v1(
    (select slug from app_v2.shelters where canonical_source_reference = 'roll-500'))),
  1, 'and the 410 page still shows its last address');
select set_eq(
  'select path_hash from app_v2.retired_shelter_path_hashes',
  'select path_hash from app_v2.compute_retired_shelter_path_hashes_v1()',
  'the rollback rewrote the stored 410 list itself');
select ok(
  not has_function_privilege('anon', 'app_v2.is_set_aside_by_rollback_v1(text, text)', 'execute')
  and not has_function_privilege('authenticated', 'app_v2.is_set_aside_by_rollback_v1(text, text)', 'execute'),
  'the rollback test is not callable by the public');

-- The next import is not a rollback: the rule is off again.
select pg_temp.dec_run(4, 505);
select pg_temp.dec_stage(4, 'roll-', 1, 499);
select pg_temp.dec_stage(4, 'late-a', 1, 1);
select pg_temp.dec_stage_postcode_fixtures(4);
select is(pg_temp.dec_publish(4), 'published', 'the next import publishes (late-b has now really left BBR)');
select ok(
  exists (select 1 from app_v2.retired_shelter_path_hashes_v1() where path_hash = pg_temp.dec_slug_hash('late-b1')),
  'once an import confirms the registration is gone from BBR, it answers 410');
select is(
  (select count(*)::integer from app_v2.resolve_retired_shelter_v1(
    (select slug from app_v2.shelters where canonical_source_reference = 'late-b1'))),
  1, 'and the 410 page shows it');

-- ---------------------------------------------------------------------------
-- 3. The unused country map RPC
-- ---------------------------------------------------------------------------
select ok(
  not has_function_privilege('anon',
    'app_v2.get_country_map_features_public_v1(double precision, double precision, double precision, double precision, integer, integer)',
    'execute')
  and not has_function_privilege('authenticated',
    'app_v2.get_country_map_features_public_v1(double precision, double precision, double precision, double precision, integer, integer)',
    'execute'),
  'anon and authenticated can no longer run the country map scan');
select ok(
  has_function_privilege('service_role',
    'app_v2.get_country_map_features_public_v1(double precision, double precision, double precision, double precision, integer, integer)',
    'execute'),
  'the function still exists for the service role, so an app rollback can be supported');
set local role anon;
select throws_ok(
  'select * from app_v2.get_country_map_features_public_v1(58, 54, 16, 7, 6, 100)',
  '42501', null, 'a call as anon is denied');
reset role;

select * from finish();
rollback;
