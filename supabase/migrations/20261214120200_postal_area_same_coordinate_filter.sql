-- A postcode could keep an excluded address's position, and one bad
-- coordinate could stop the whole postcode refresh.
--
-- refresh_postal_areas_from_registrations_v1 (20261110120200) builds a
-- postcode's position from the public registrations that have coordinates
-- (:44-46), but decided that a postcode had "lost its registrations" from
-- every public registration, with or without coordinates (:79-81). When the
-- only registration with coordinates in a postcode was excluded and another
-- public registration without coordinates remained, the postcode was neither
-- updated nor cleared: the excluded address's coordinate stayed readable
-- through postal_area_public_v1 (review of 14 December 2026). The fix of 10
-- November (M5) only covered a postcode that lost every registration.
--
-- Both statements now use the same filter: a public registration with a
-- four-digit postcode and a coordinate inside Denmark.
--
-- Inside Denmark means latitude 54 to 58 and longitude 7 to 16, the ranges of
-- the check constraints on app_v2.postal_areas (20261002085614:266-267).
-- Candidates are only checked against -90..90 and -180..180, so one wrong
-- point from the source (for example 0, 0) could pull a postcode's average
-- outside the constraint, and the check violation aborted the refresh for all
-- postcodes. Such a point is now left out of the average. "between" is false
-- for null, so it also replaces the two "is not null" tests.
--
-- has_registrations therefore means "has public registrations that give a
-- position". The app does not read the column. upsert_dar_postal_areas_v1
-- uses it to decide whether DAR may write the position, which is what a
-- postcode without usable registration coordinates needs.
--
-- Otherwise identical to 20261110120200_postal_area_clears_lost_position.sql.

create or replace function app_v2.refresh_postal_areas_from_registrations_v1()
returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_rows integer;
begin
  with aggregated as (
    select
      s.postal_code as postnr,
      mode() within group (order by s.city) as name,
      coalesce(
        array_agg(distinct m.code order by m.code) filter (where m.code is not null),
        '{}'
      ) as municipality_codes,
      avg(s.latitude)::double precision as latitude,
      avg(s.longitude)::double precision as longitude
    from app_v2.shelter_public_v2 s
    left join app_v2.municipalities m on m.id = s.municipality_id
    -- Keep this filter identical to the one in the update below.
    where s.postal_code ~ '^[0-9]{4}$'
      and s.latitude between 54 and 58
      and s.longitude between 7 and 16
    group by s.postal_code
  )
  insert into app_v2.postal_areas as area (
    postnr, name, municipality_codes, latitude, longitude, position_source, has_registrations, updated_at
  )
  select postnr, name, municipality_codes, latitude, longitude, 'registrations', true, timezone('utc', now())
  from aggregated
  on conflict (postnr) do update
    -- Added to the known codes, never replacing them: the registrations can
    -- all lie on one side of a municipal border that crosses the postcode.
    set municipality_codes = coalesce(
          (
            select array_agg(distinct code order by code)
            from unnest(area.municipality_codes || excluded.municipality_codes) as code
          ),
          '{}'
        ),
        latitude = excluded.latitude,
        longitude = excluded.longitude,
        position_source = 'registrations',
        has_registrations = true,
        updated_at = excluded.updated_at;
  get diagnostics v_rows = row_count;

  -- A postcode that lost the registrations that gave it a position: forget
  -- that position, so the importer asks DAR for one again. A DAR position
  -- stays. "Lost" is decided by the same filter as the aggregate above, so a
  -- postcode whose remaining public registrations have no usable coordinates
  -- does not keep the position of one that was excluded.
  update app_v2.postal_areas area
  set has_registrations = false,
      latitude = case when area.position_source = 'registrations' then null else area.latitude end,
      longitude = case when area.position_source = 'registrations' then null else area.longitude end,
      position_source = case when area.position_source = 'registrations' then null else area.position_source end,
      updated_at = timezone('utc', now())
  where (area.has_registrations or area.position_source = 'registrations')
    and area.postnr not in (
      select s.postal_code
      from app_v2.shelter_public_v2 s
      where s.postal_code ~ '^[0-9]{4}$'
        and s.latitude between 54 and 58
        and s.longitude between 7 and 16
    );

  return v_rows;
end;
$$;

revoke all on function app_v2.refresh_postal_areas_from_registrations_v1() from public, anon, authenticated;
grant execute on function app_v2.refresh_postal_areas_from_registrations_v1() to service_role;
