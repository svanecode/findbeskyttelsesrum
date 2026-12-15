-- After a rollback, registrations newer than the restored dataset answered 410.
--
-- rollback_dataset_publication_as_owner_v1 (20261101120100:94-99) first marks
-- every registration of the source missing_from_source and then restores the
-- target snapshot. A registration first imported after the target is not in
-- the snapshot, so it stays missing_from_source and both 410 lookups reported
-- it as removed from BBR until the next import brought it back (review of 14
-- December 2026). BBR has not removed it. A 410 tells search engines to drop
-- the address for good, and the rollback is meant to be temporary.
--
-- Existing columns express the case exactly:
--   - the current publication is a rollback: dataset_publications.is_current
--     and published_by_type = 'moderator_rollback',
--   - the rollback copies the target snapshot under its own publication id
--     (20261101120100:204-232), and that snapshot holds every registration of
--     the source that existed at the target, removed ones included
--     (20260821160328:805-807). A registration of the source that is not in
--     it was first imported later.
--
-- Such a registration is left out of the 410 list and of the 410 page while
-- the rollback is current. Its address then answers 404 (it is not public
-- either), which is the honest answer for a dataset that does not know it. A
-- registration that was already missing at the target is in the snapshot and
-- keeps answering 410. The next import publication is not a rollback, so the
-- rule switches itself off. The publication ledger trigger from 20261214120100
-- rewrites the 410 list inside the rollback and inside that import.
--
-- If the snapshot rows of the current rollback were ever gone
-- (snapshot_available = false, which retention never does to the newest
-- publication), the rule is off and the old behaviour applies.

create or replace function app_v2.is_set_aside_by_rollback_v1(
  p_canonical_source_name text,
  p_canonical_source_reference text
)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1
    from app_v2.dataset_publications current_publication
    where current_publication.source_name = 'datafordeler-bbr-dar'
      and current_publication.is_current = true
      and current_publication.published_by_type = 'moderator_rollback'
      and current_publication.snapshot_available = true
      and p_canonical_source_name = current_publication.source_name
      and p_canonical_source_reference is not null
      and not exists (
        select 1
        from app_v2.dataset_publication_shelters snapshot
        where snapshot.publication_id = current_publication.id
          and snapshot.canonical_source_reference = p_canonical_source_reference
      )
  );
$$;

revoke all on function app_v2.is_set_aside_by_rollback_v1(text, text) from public, anon, authenticated;
grant execute on function app_v2.is_set_aside_by_rollback_v1(text, text) to service_role;

comment on function app_v2.is_set_aside_by_rollback_v1(text, text) is
'True while the current publication is an owner rollback and the registration is not in the restored snapshot, that is, it was first imported after the dataset the owner went back to. Such a registration is not removed from BBR and must not answer 410.';

-- 20261214120100 with one more condition on the removed registrations.
create or replace function app_v2.compute_retired_shelter_path_hashes_v1()
returns table (path_hash text)
language sql
stable
security definer
set search_path = ''
as $$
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
      and not app_v2.is_set_aside_by_rollback_v1(s.canonical_source_name, s.canonical_source_reference)
  ), paths as (
    select slug as path from retired
    union
    select alias.alias_slug from app_v2.shelter_slug_aliases alias inner join retired on retired.id = alias.shelter_id
    union
    select alias.path_slug from app_v2.shelter_path_aliases alias inner join retired on retired.id = alias.shelter_id
  )
  select encode(sha256(convert_to(path, 'UTF8')), 'hex')
  from paths
  -- A path a public registration owns right now is served, not removed.
  -- NOT IN, so the readable-path view is read once, not once per path.
  where paths.path not in (
    select current_path.path_slug from app_v2.shelter_readable_path_v1 current_path
    where current_path.path_slug is not null
  );
$$;


revoke all on function app_v2.compute_retired_shelter_path_hashes_v1() from public, anon, authenticated;
grant execute on function app_v2.compute_retired_shelter_path_hashes_v1() to service_role;

-- 20261110120100 with the same condition, so the 410 page and the 410 list
-- still agree.
create or replace function app_v2.resolve_retired_shelter_v1(p_slug text)
returns table (
  address_line1 text,
  postal_code text,
  city text,
  latitude numeric,
  longitude numeric
)
language plpgsql
stable
security definer
set search_path = ''
as $$
#variable_conflict use_column
declare
  v_row record;
begin
  if p_slug is null or length(trim(p_slug)) not between 1 and 240 then
    return;
  end if;

  select
    coalesce(override_row.address_line1, s.address_line1) as address_line1,
    coalesce(override_row.postal_code, s.postal_code) as postal_code,
    coalesce(override_row.city, s.city) as city,
    s.latitude,
    s.longitude
  into v_row
  from (
    select shelter.id
    from app_v2.shelters shelter
    where shelter.slug = p_slug
    union
    select alias.shelter_id from app_v2.shelter_slug_aliases alias where alias.alias_slug = p_slug
    union
    select alias.shelter_id from app_v2.shelter_path_aliases alias where alias.path_slug = p_slug
  ) c
  inner join app_v2.shelters s on s.id = c.id
  inner join app_v2.application_code_eligibility e
    on e.source_name = 'datafordeler-bbr-dar'
   and e.application_code = s.source_application_code
   and e.is_nearby_eligible = true
  left join lateral (
    select active_override.*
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
    and not app_v2.is_set_aside_by_rollback_v1(s.canonical_source_name, s.canonical_source_reference)
  limit 1;

  if not found then
    return;
  end if;

  -- The path belongs to a public registration today: the page serves it.
  if exists (
    select 1 from app_v2.shelter_readable_path_v1 current_path where current_path.path_slug = p_slug
  ) then
    return;
  end if;

  return query select v_row.address_line1, v_row.postal_code, v_row.city, v_row.latitude, v_row.longitude;
end;
$$;


revoke all on function app_v2.resolve_retired_shelter_v1(text) from public;
grant execute on function app_v2.resolve_retired_shelter_v1(text) to anon, authenticated, service_role;

comment on function app_v2.resolve_retired_shelter_v1(text) is
'The last address of a registration removed from BBR, found by any path it has had. Empty when the path is the readable path of a public registration today, and for registrations an owner rollback has set aside.';

-- Bring the stored list in line (a no-op unless a rollback is current now).
select app_v2.refresh_retired_shelter_path_hashes_v1();
