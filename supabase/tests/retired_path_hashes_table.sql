begin;

create extension if not exists pgtap with schema extensions;

select plan(27);

-- Review of 14 December 2026: the 410 list is read from a table
-- (20261214120100_retired_path_hashes_table.sql). The table must hold exactly
-- what the former function body computed, after every kind of change, without
-- anyone calling a refresh by hand.

-- The former body of retired_shelter_path_hashes_v1, copied from
-- 20261110120100_retired_shelters_leave_live_paths.sql:101-135. Kept here in
-- full so the comparison does not depend on any function of the new migration.
create temporary view old_retired_path_hashes as
  with retired as (
    select s.id, s.slug
    from app_v2.shelters s
    inner join app_v2.application_code_eligibility e
      on e.source_name = 'datafordeler-bbr-dar'
     and e.application_code = s.source_application_code
     and e.is_nearby_eligible = true
    left join lateral (
      select active_override.capacity
      from app_v2.shelter_overrides active_override
      where active_override.shelter_id = s.id
        and active_override.is_active = true
        and active_override.effective_from <= timezone('utc', now())
        and (
          active_override.effective_until is null
          or active_override.effective_until > timezone('utc', now())
        )
      order by active_override.effective_from desc, active_override.created_at desc
      limit 1
    ) override_row on true
    where s.import_state = 'missing_from_source'
      and s.publication_state = 'published'
      and coalesce(override_row.capacity, s.capacity) >= 40
      and not app_v2.is_shelter_excluded_v1(s.id)
  ), paths as (
    select slug as path from retired
    union
    select alias.alias_slug from app_v2.shelter_slug_aliases alias inner join retired on retired.id = alias.shelter_id
    union
    select alias.path_slug from app_v2.shelter_path_aliases alias inner join retired on retired.id = alias.shelter_id
  )
  select encode(sha256(convert_to(path, 'UTF8')), 'hex') as path_hash
  from paths
  where paths.path not in (
    select current_path.path_slug from app_v2.shelter_readable_path_v1 current_path
    where current_path.path_slug is not null
  );

create function pg_temp.hash_of(p_path text) returns text
language sql immutable as $$ select encode(sha256(convert_to(p_path, 'UTF8')), 'hex') $$;

-- 0. Privileges and shape.
select ok(
  has_function_privilege('anon', 'app_v2.retired_shelter_path_hashes_v1()', 'execute')
  and has_function_privilege('authenticated', 'app_v2.retired_shelter_path_hashes_v1()', 'execute'),
  'the site can still read the 410 list');
select ok(
  not has_table_privilege('anon', 'app_v2.retired_shelter_path_hashes', 'select')
  and not has_table_privilege('authenticated', 'app_v2.retired_shelter_path_hashes', 'select,insert,update,delete')
  and has_table_privilege('service_role', 'app_v2.retired_shelter_path_hashes', 'insert'),
  'only the service role can touch the table');
select ok(
  (select relrowsecurity from pg_class where oid = 'app_v2.retired_shelter_path_hashes'::regclass),
  'the table has row level security');
select ok(
  not has_function_privilege('anon', 'app_v2.refresh_retired_shelter_path_hashes_v1()', 'execute')
  and not has_function_privilege('authenticated', 'app_v2.refresh_retired_shelter_path_hashes_v1()', 'execute')
  and not has_function_privilege('anon', 'app_v2.compute_retired_shelter_path_hashes_v1()', 'execute')
  and not has_function_privilege('authenticated', 'app_v2.compute_retired_shelter_path_hashes_v1()', 'execute')
  and not has_function_privilege('anon', 'app_v2.refresh_retired_shelter_path_hashes_trigger_v1()', 'execute'),
  'the slow computation and the refresh are not public');
select is(
  (select pg_get_function_result('app_v2.retired_shelter_path_hashes_v1()'::regprocedure)),
  'TABLE(path_hash text)',
  'the public function keeps its result column');

-- Fixture: six registrations. A to D leave BBR, E and F stay public.
insert into app_v2.municipalities (id, code, slug, name)
values ('84000000-0000-0000-0000-000000000001', '9984', 'hashtabel-test-kommune', 'Hashtabel Test Kommune');

insert into app_v2.application_code_eligibility (source_name, application_code, label, is_nearby_eligible)
values ('datafordeler-bbr-dar', '984', 'Hash table fixture', true)
on conflict (source_name, application_code) do update set is_nearby_eligible = true;

insert into app_v2.shelters (
  id, municipality_id, slug, name, address_line1, postal_code, city, latitude, longitude,
  capacity, status, summary, publication_state, import_state, source_application_code,
  canonical_source_name, canonical_source_reference
) values
  ('84000000-0000-0000-0000-000000000011', '84000000-0000-0000-0000-000000000001', 'x', 'A',
   'Hashvej 1', '9984', 'Testby', 56.1, 10.1, 200, 'active', 'A', 'published', 'active', '984',
   'datafordeler-bbr-dar', 'hash-a'),
  ('84000000-0000-0000-0000-000000000012', '84000000-0000-0000-0000-000000000001', 'x', 'B',
   'Hashvej 2', '9984', 'Testby', 56.1, 10.1, 200, 'active', 'B', 'published', 'active', '984',
   'datafordeler-bbr-dar', 'hash-b'),
  ('84000000-0000-0000-0000-000000000013', '84000000-0000-0000-0000-000000000001', 'x', 'C',
   'Hashvej 3', '9984', 'Testby', 56.1, 10.1, 30, 'active', 'C', 'published', 'active', '984',
   'datafordeler-bbr-dar', 'hash-c'),
  ('84000000-0000-0000-0000-000000000014', '84000000-0000-0000-0000-000000000001', 'x', 'D',
   'Delevej 4', '9984', 'Testby', 56.1, 10.1, 200, 'active', 'D', 'published', 'active', '984',
   'datafordeler-bbr-dar', 'hash-d'),
  ('84000000-0000-0000-0000-000000000015', '84000000-0000-0000-0000-000000000001', 'x', 'E',
   'Delevej 4', '9984', 'Testby', 56.1, 10.1, 60, 'active', 'E', 'published', 'active', '984',
   'datafordeler-bbr-dar', 'hash-e'),
  ('84000000-0000-0000-0000-000000000016', '84000000-0000-0000-0000-000000000001', 'x', 'F',
   'Hashvej 6', '9984', 'Testby', 56.1, 10.1, 200, 'active', 'F', 'published', 'active', '984',
   'datafordeler-bbr-dar', 'hash-f');
update app_v2.shelters
set publication_state = 'published', import_state = 'active', source_application_code = '984'
where id::text like '84000000-%';

create temporary table hash_fixture on commit drop as
select right(id::text, 2) as key, id, slug, pg_temp.hash_of(slug) as slug_hash
from app_v2.shelters where id::text like '84000000-%';

-- Older importer slugs for A, and today's readable paths for everyone.
insert into app_v2.shelter_slug_aliases (alias_slug, shelter_id)
values ('hashvej-1-gammel-importsti', '84000000-0000-0000-0000-000000000011');
select app_v2.refresh_shelter_path_aliases_v1();

select set_eq(
  'select path_hash from app_v2.retired_shelter_path_hashes_v1()',
  'select path_hash from old_retired_path_hashes',
  'with nothing removed the table equals the old logic');

-- 1. BBR drops A to D. A direct change to shelters refreshes the table.
update app_v2.shelters set import_state = 'missing_from_source'
where id in (
  '84000000-0000-0000-0000-000000000011', '84000000-0000-0000-0000-000000000012',
  '84000000-0000-0000-0000-000000000013', '84000000-0000-0000-0000-000000000014');

select set_eq(
  'select path_hash from app_v2.retired_shelter_path_hashes_v1()',
  'select path_hash from old_retired_path_hashes',
  'after registrations left BBR the table equals the old logic');
select set_eq(
  'select path_hash from app_v2.retired_shelter_path_hashes',
  'select path_hash from app_v2.compute_retired_shelter_path_hashes_v1()',
  'the table equals the private computation');
select ok(
  (select count(*) = 3 from app_v2.retired_shelter_path_hashes_v1()
   where path_hash in (
     (select slug_hash from hash_fixture where key = '11'),
     pg_temp.hash_of('hashvej-1-gammel-importsti'),
     pg_temp.hash_of('hashvej-1-9984-testby'))),
  'A is listed under its slug, its old importer slug and its readable path');
select ok(
  not exists (select 1 from app_v2.retired_shelter_path_hashes_v1()
    where path_hash = (select slug_hash from hash_fixture where key = '13')),
  'C (30 places) is not listed');
select ok(
  not exists (select 1 from app_v2.retired_shelter_path_hashes_v1()
    where path_hash = pg_temp.hash_of('delevej-4-9984-testby')),
  'the plain path D left behind belongs to E now and is not listed');
select is(
  (select count(*)::integer from app_v2.retired_shelter_path_hashes_v1()),
  (select count(distinct path_hash)::integer from app_v2.retired_shelter_path_hashes_v1()),
  'no hash is listed twice');

-- The site's own call: anon, ordered and paged by PostgREST.
set local role anon;
select ok(
  (select count(*) >= 6 from app_v2.retired_shelter_path_hashes_v1()),
  'anon reads the list');
select throws_ok(
  'select 1 from app_v2.retired_shelter_path_hashes',
  '42501', null, 'anon cannot read the table itself');
reset role;

-- 2. Moderation: an exclusion takes the registration off the list at once.
insert into app_v2.shelter_exclusions (shelter_id, source, reason)
values ('84000000-0000-0000-0000-000000000011', 'manual', 'Ejeren har bedt om at få adressen fjernet');
select ok(
  not exists (select 1 from app_v2.retired_shelter_path_hashes_v1()
    where path_hash in (
      (select slug_hash from hash_fixture where key = '11'),
      pg_temp.hash_of('hashvej-1-gammel-importsti'),
      pg_temp.hash_of('hashvej-1-9984-testby'))),
  'an excluded registration is gone from the list in the same transaction');
select set_eq(
  'select path_hash from app_v2.retired_shelter_path_hashes_v1()',
  'select path_hash from old_retired_path_hashes',
  'after an exclusion the table equals the old logic');

update app_v2.shelter_exclusions set is_active = false
where shelter_id = '84000000-0000-0000-0000-000000000011';
select ok(
  exists (select 1 from app_v2.retired_shelter_path_hashes_v1()
    where path_hash = (select slug_hash from hash_fixture where key = '11')),
  'a lifted exclusion puts it back');

-- 3. Moderation: a capacity override in either direction.
insert into app_v2.shelter_overrides (shelter_id, capacity, reason)
values
  ('84000000-0000-0000-0000-000000000012', 20, 'Ejeren har dokumenteret 20 pladser'),
  ('84000000-0000-0000-0000-000000000013', 80, 'Ejeren har dokumenteret 80 pladser');
select ok(
  not exists (select 1 from app_v2.retired_shelter_path_hashes_v1()
    where path_hash = (select slug_hash from hash_fixture where key = '12'))
  and exists (select 1 from app_v2.retired_shelter_path_hashes_v1()
    where path_hash = (select slug_hash from hash_fixture where key = '13')),
  'overrides below and above 40 places move registrations off and onto the list');
select set_eq(
  'select path_hash from app_v2.retired_shelter_path_hashes_v1()',
  'select path_hash from old_retired_path_hashes',
  'after overrides the table equals the old logic');

-- 4. The allowlist.
update app_v2.application_code_eligibility set is_nearby_eligible = false
where source_name = 'datafordeler-bbr-dar' and application_code = '984';
select is(
  (select count(*)::integer from app_v2.retired_shelter_path_hashes_v1()
   where path_hash in (select slug_hash from hash_fixture)), 0,
  'a usage code taken off the allowlist empties the list for its registrations');
update app_v2.application_code_eligibility set is_nearby_eligible = true
where source_name = 'datafordeler-bbr-dar' and application_code = '984';
select set_eq(
  'select path_hash from app_v2.retired_shelter_path_hashes_v1()',
  'select path_hash from old_retired_path_hashes',
  'after allowlist changes the table equals the old logic');

-- 5. The path history. E leaves too, so nobody owns the Delevej path and it
-- must answer 410. Then the alias refresh runs, as after every import.
update app_v2.shelters set import_state = 'missing_from_source'
where id = '84000000-0000-0000-0000-000000000015';
select ok(
  exists (select 1 from app_v2.retired_shelter_path_hashes_v1()
    where path_hash = pg_temp.hash_of('delevej-4-9984-testby')),
  'a path nobody owns any more is listed');
select app_v2.refresh_shelter_path_aliases_v1();
select set_eq(
  'select path_hash from app_v2.retired_shelter_path_hashes_v1()',
  'select path_hash from old_retired_path_hashes',
  'after the path history refresh the table equals the old logic');
select is(
  (select app_v2.refresh_retired_shelter_path_hashes_v1()), 0,
  'a refresh with nothing to change writes nothing');

-- A manual correction of a path history is picked up as well.
insert into app_v2.shelter_slug_aliases (alias_slug, shelter_id)
values ('hashvej-2-gammel-importsti', '84000000-0000-0000-0000-000000000014');
select ok(
  exists (select 1 from app_v2.retired_shelter_path_hashes_v1()
    where path_hash = pg_temp.hash_of('hashvej-2-gammel-importsti')),
  'a new old-slug alias of a removed registration is listed');

-- 6. A registration that comes back is served again, not removed.
update app_v2.shelters set import_state = 'active'
where id = '84000000-0000-0000-0000-000000000014';
select ok(
  not exists (select 1 from app_v2.retired_shelter_path_hashes_v1()
    where path_hash = (select slug_hash from hash_fixture where key = '14')),
  'a registration that returns to BBR leaves the list at once');
select set_eq(
  'select path_hash from app_v2.retired_shelter_path_hashes_v1()',
  'select path_hash from old_retired_path_hashes',
  'at the end the table equals the old logic');

select * from finish();
rollback;
