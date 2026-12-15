-- The publication gates never looked at the public set.
--
-- publish_datafordeler_import_internal_v2 (20260821160328, the gates at
-- :502-540) counts all staged candidates (about 23,600) and tolerates a 20 %
-- drop in records and capacity. Only about 10,085 of them pass
-- app_v2.shelter_public_v2 (capacity of at least 40 and an allowlisted BBR
-- usage code), and nothing counted those (review of 14 December 2026):
--
--   1. If Datafordeler returns the usage code as null or in a new format,
--      every candidate is still staged, every existing gate passes, and the
--      public site is empty after the publication.
--   2. If the source scan ends early but reports itself complete, up to 20 %
--      of the registrations become missing_from_source and answer 410.
--
-- The publisher now also computes how many candidates would be public once
-- the run is promoted, and rejects the publication when
--
--   - that number is below 97 % of the registrations public today, or
--   - more than 2 % of the registrations public today are absent from the run.
--
-- A rejection takes the same path as the other gates: the run ends as failed
-- and rejected with the reasons in quality_gate_reasons, the candidates are
-- deleted and the live data is untouched. The importer needs no change.
--
-- Call chain, unchanged: publish_datafordeler_import_v3 (snapshot chronology,
-- 20260906202722) -> publish_datafordeler_import_internal_v3 (BBR/DAR mapping
-- gate, 20260821203117) -> publish_datafordeler_import_internal_v2 (this
-- file). No migration has redefined internal_v2 since 20260821160328.

-- ---------------------------------------------------------------------------
-- 1. Manual override
-- ---------------------------------------------------------------------------
-- A real change can exceed the limits, for example when BBR retires a usage
-- code. No gate had an override until now. The owner approves one
-- publication in advance, with a reason. The approval lifts only the
-- public-set gate, is spent by the first publication that needs it, and
-- lapses unused after its validity. It never lifts the other gates.

create table if not exists app_v2.public_set_gate_overrides (
  id uuid primary key default gen_random_uuid(),
  source_name text not null default 'datafordeler-bbr-dar'
    check (source_name = 'datafordeler-bbr-dar'),
  reason text not null check (length(trim(reason)) between 10 and 500),
  created_at timestamptz not null default now(),
  expires_at timestamptz not null,
  consumed_at timestamptz,
  consumed_by_import_run_id uuid references app_v2.import_runs(id) on delete set null,
  check (expires_at > created_at)
);

-- The foreign key gets its own index, as the other import foreign keys have
-- (20260821160508).
create index if not exists app_v2_public_set_gate_overrides_run_idx
on app_v2.public_set_gate_overrides (consumed_by_import_run_id)
where consumed_by_import_run_id is not null;

alter table app_v2.public_set_gate_overrides enable row level security;

revoke all on table app_v2.public_set_gate_overrides from public, anon, authenticated;
grant select, insert, update, delete on table app_v2.public_set_gate_overrides to service_role;

comment on table app_v2.public_set_gate_overrides is
'One-time owner approvals that let one import publication through the public-set quality gate. Written by approve_public_set_drop_v1, spent by the publisher. Private, service role only.';

create or replace function app_v2.approve_public_set_drop_v1(
  p_reason text,
  p_valid_hours integer default 24
)
returns uuid
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  approval_id uuid;
begin
  if p_reason is null or length(trim(p_reason)) not between 10 and 500 then
    raise exception 'A reason of 10 to 500 characters is required';
  end if;
  if p_valid_hours is null or p_valid_hours not between 1 and 72 then
    raise exception 'An approval is valid for 1 to 72 hours';
  end if;

  -- One open approval at a time: a second call replaces the first.
  update app_v2.public_set_gate_overrides approval
  set expires_at = greatest(approval.created_at + interval '1 microsecond', now())
  where approval.consumed_at is null
    and approval.expires_at > now();

  insert into app_v2.public_set_gate_overrides (reason, expires_at)
  values (trim(p_reason), now() + make_interval(hours => p_valid_hours))
  returning id into approval_id;

  insert into app_v2.audit_events (
    actor_type, actor_identifier, entity_type, entity_id, event_type, payload
  ) values (
    'service_role',
    null,
    'public_set_gate_override',
    approval_id,
    'public_set_gate_override_approved',
    jsonb_build_object('reason', trim(p_reason), 'valid_hours', p_valid_hours)
  );

  return approval_id;
end;
$$;

revoke all on function app_v2.approve_public_set_drop_v1(text, integer)
from public, anon, authenticated;
grant execute on function app_v2.approve_public_set_drop_v1(text, integer) to service_role;

comment on function app_v2.approve_public_set_drop_v1(text, integer) is
'Service role only. Approves the next import publication to pass the public-set quality gate (below 97 % of the public registrations, or more than 2 % of them missing) once, within p_valid_hours. Does not lift any other gate. Run it from the SQL editor before starting the import again.';

-- ---------------------------------------------------------------------------
-- 2. The publisher
-- ---------------------------------------------------------------------------
-- Identical to 20260821160328_versioned_import_publishing.sql:420-863 except
-- for the blocks marked "Public-set gate" and "Spend the approval", and the
-- extra keys in the quality metrics. Still security invoker, still callable
-- only through internal_v3 (every execute grant was revoked in 20260821203117;
-- create or replace keeps owner and grants).

create or replace function app_v2.publish_datafordeler_import_internal_v2(
  p_import_run_id uuid,
  p_source_name text,
  p_records_seen integer,
  p_records_staged integer,
  p_pages_fetched integer,
  p_last_successful_cursor text,
  p_finished_at timestamptz
)
returns jsonb
language plpgsql
volatile
security invoker
set search_path = ''
as $$
declare
  current_publication app_v2.dataset_publications%rowtype;
  new_publication_id uuid;
  candidate_count integer;
  candidate_capacity bigint;
  candidate_coordinate_count integer;
  candidate_municipality_count integer;
  coordinate_coverage numeric;
  previous_coordinate_coverage numeric;
  required_record_count integer;
  required_capacity bigint;
  quality_reasons text[] := '{}'::text[];
  v_quality_metrics jsonb;
  missing_count integer;
  -- Public-set gate (review of 14 December 2026).
  current_public_references text[];
  current_public_count integer;
  projected_public_count integer;
  public_missing_count integer;
  required_public_count integer;
  allowed_public_missing_count integer;
  public_set_reasons text[] := '{}'::text[];
  public_set_override_id uuid;
begin
  perform pg_advisory_xact_lock(hashtextextended('app_v2:datafordeler-publication', 0));

  if p_source_name <> 'datafordeler-bbr-dar'
    or p_records_seen < 1
    or p_records_staged <> p_records_seen
    or p_pages_fetched < 1
    or p_finished_at is null then
    raise exception 'Import publication counters or timestamp are invalid';
  end if;

  perform 1
  from app_v2.import_runs run
  where run.id = p_import_run_id
    and run.source_name = p_source_name
    and run.status = 'running'
  for update;

  if not found then
    raise exception 'Import run is not eligible for publication';
  end if;

  select publication.*
  into current_publication
  from app_v2.dataset_publications publication
  where publication.source_name = p_source_name
    and publication.is_current = true
  for update;

  select
    count(*)::integer,
    coalesce(sum(candidate.capacity), 0)::bigint,
    count(*) filter (
      where candidate.latitude is not null and candidate.longitude is not null
    )::integer,
    count(distinct candidate.municipality_code)::integer
  into
    candidate_count,
    candidate_capacity,
    candidate_coordinate_count,
    candidate_municipality_count
  from app_v2.import_shelter_candidates candidate
  where candidate.import_run_id = p_import_run_id
    and candidate.source_name = p_source_name;

  coordinate_coverage := case
    when candidate_count = 0 then 0
    else round(candidate_coordinate_count::numeric / candidate_count, 4)
  end;
  previous_coordinate_coverage := case
    when current_publication.record_count = 0 then 0
    else current_publication.coordinate_count::numeric / current_publication.record_count
  end;
  required_record_count := case
    when current_publication.id is null or current_publication.record_count = 0 then 500
    else greatest(500, ceil(current_publication.record_count * 0.80)::integer)
  end;
  required_capacity := case
    when current_publication.id is null or current_publication.total_capacity = 0 then 1
    else ceil(current_publication.total_capacity * 0.80)::bigint
  end;

  if candidate_count <> p_records_seen then
    quality_reasons := array_append(quality_reasons, 'Antallet af unikke stagingposter matcher ikke kildetælleren.');
  end if;
  if candidate_count < required_record_count then
    quality_reasons := array_append(
      quality_reasons,
      format('Kun %s poster mod minimum %s.', candidate_count, required_record_count)
    );
  end if;
  if candidate_capacity < required_capacity then
    quality_reasons := array_append(
      quality_reasons,
      format('Samlet kapacitet %s er under minimum %s.', candidate_capacity, required_capacity)
    );
  end if;
  if coordinate_coverage < 0.35 then
    quality_reasons := array_append(
      quality_reasons,
      format('Koordinatdækning %s er under 35 procent.', round(coordinate_coverage * 100, 1))
    );
  end if;
  if current_publication.id is not null
    and previous_coordinate_coverage > 0
    and coordinate_coverage < previous_coordinate_coverage - 0.05 then
    quality_reasons := array_append(
      quality_reasons,
      'Koordinatdækningen er faldet mere end 5 procentpoint.'
    );
  end if;
  if current_publication.id is not null
    and current_publication.municipality_count > 0
    and candidate_municipality_count < ceil(current_publication.municipality_count * 0.80)::integer then
    quality_reasons := array_append(
      quality_reasons,
      'Kommunedækningen er faldet mere end 20 procent.'
    );
  end if;

  -- Public-set gate. The gates above count every staged candidate, but only
  -- the rows that pass app_v2.shelter_public_v2 reach the site. Count what is
  -- public now and what would be public once this run is promoted.
  --
  -- Now: this source's rows in the public view, and how many of them are
  -- absent from the run (they would become missing_from_source and answer
  -- 410).
  select array_agg(shelter.canonical_source_reference)
  into current_public_references
  from app_v2.shelter_public_v2 public_shelter
  join app_v2.shelters shelter on shelter.id = public_shelter.id
  where shelter.canonical_source_name = p_source_name
    and shelter.canonical_source_reference is not null;

  current_public_count := coalesce(cardinality(current_public_references), 0);

  -- A set difference, on purpose. The staging rows have just been written and
  -- the planner usually believes the table is empty. Any join between the
  -- candidates and the public view then became a nested loop that rescanned
  -- the view, or probed the wrong staging index, once per row: 24 seconds to
  -- more than 10 minutes on a production-sized scratch copy, against the 60
  -- second limit of the publisher. EXCEPT reads each side once whatever the
  -- statistics say.
  select count(*)::integer
  into public_missing_count
  from (
    select unnest(current_public_references)
    except
    select candidate.canonical_source_reference
    from app_v2.import_shelter_candidates candidate
    where candidate.import_run_id = p_import_run_id
  ) missing_reference;

  -- After: the predicate of app_v2.shelter_public_v2
  -- (20260820105609_moderator_workflow.sql) applied to the candidates as the
  -- upsert below will write them. import_state becomes 'active' for every
  -- candidate. publication_state is kept for a known registration and becomes
  -- 'published' for a new one (app_v2_set_import_publication_state, this
  -- function only runs inside the passed mapping gate). Overrides and
  -- exclusions by shelter id apply to known registrations, exclusions by
  -- source reference and by address apply to the candidate's own values.
  -- Every join below reaches its table through an index or reads a small
  -- table, so this query is cheap with or without statistics on the staging
  -- rows (about 100 ms for 23,600 candidates). Do not join the public view or
  -- another unindexed subquery in here, see the note above.
  select count(*)::integer
  into projected_public_count
  from app_v2.import_shelter_candidates candidate
  join app_v2.application_code_eligibility eligibility
    on eligibility.source_name = 'datafordeler-bbr-dar'
   and eligibility.application_code = candidate.source_application_code
   and eligibility.is_nearby_eligible = true
  left join app_v2.shelters shelter
    on shelter.canonical_source_name = p_source_name
   and shelter.canonical_source_reference = candidate.canonical_source_reference
  left join lateral (
    select active_override.capacity
    from app_v2.shelter_overrides active_override
    where active_override.shelter_id = shelter.id
      and active_override.is_active = true
      and active_override.effective_from <= timezone('utc', now())
      and (
        active_override.effective_until is null
        or active_override.effective_until > timezone('utc', now())
      )
    order by active_override.effective_from desc, active_override.created_at desc
    limit 1
  ) override_row on true
  where candidate.import_run_id = p_import_run_id
    and candidate.source_name = p_source_name
    and coalesce(shelter.publication_state, 'published') = 'published'
    and coalesce(override_row.capacity, candidate.capacity) >= 40
    and not exists (
      select 1
      from app_v2.shelter_exclusions exclusion
      where exclusion.is_active = true
        and (
          exclusion.shelter_id = shelter.id
          or (
            exclusion.canonical_source_name is not null
            and exclusion.canonical_source_reference is not null
            and exclusion.canonical_source_name = p_source_name
            and exclusion.canonical_source_reference = candidate.canonical_source_reference
          )
          or (
            exclusion.address_line1 is not null
            and exclusion.postal_code is not null
            and regexp_replace(lower(trim(both from replace(exclusion.address_line1, ',', ' '))), '[[:space:]]+', ' ', 'g')
              = regexp_replace(lower(trim(both from replace(candidate.address_line1, ',', ' '))), '[[:space:]]+', ' ', 'g')
            and trim(both from exclusion.postal_code) = trim(both from candidate.postal_code)
            and (
              exclusion.city is null
              or regexp_replace(lower(trim(both from replace(exclusion.city, ',', ' '))), '[[:space:]]+', ' ', 'g')
               = regexp_replace(lower(trim(both from replace(candidate.city, ',', ' '))), '[[:space:]]+', ' ', 'g')
            )
          )
        )
    );

  -- With no public rows today (the very first publication, or a database that
  -- was emptied on purpose) there is nothing to protect and the gate is off.
  -- After a rollback the restored set is the current public set, and the
  -- registrations the rollback marked missing count as public again here
  -- because the upsert reactivates them, so a normal import passes.
  required_public_count := ceil(current_public_count * 0.97)::integer;
  allowed_public_missing_count := floor(current_public_count * 0.02)::integer;

  if current_public_count > 0 then
    if projected_public_count < required_public_count then
      public_set_reasons := array_append(
        public_set_reasons,
        format(
          'Kun %s registreringer ville være offentlige efter publiceringen mod minimum %s (97 procent af de nuværende %s).',
          projected_public_count, required_public_count, current_public_count
        )
      );
    end if;
    if public_missing_count > allowed_public_missing_count then
      public_set_reasons := array_append(
        public_set_reasons,
        format(
          '%s offentlige registreringer mangler i kilden og ville svare 410; højst %s (2 procent af de nuværende %s) må forsvinde i én publicering.',
          public_missing_count, allowed_public_missing_count, current_public_count
        )
      );
    end if;
  end if;

  -- The owner can approve one such publication in advance with
  -- app_v2.approve_public_set_drop_v1. The approval only lifts this gate; it is
  -- spent further down, and only when the run is actually published.
  if cardinality(public_set_reasons) > 0 then
    select approval.id
    into public_set_override_id
    from app_v2.public_set_gate_overrides approval
    where approval.source_name = p_source_name
      and approval.consumed_at is null
      and approval.expires_at > now()
    order by approval.created_at, approval.id
    limit 1
    for update;

    if public_set_override_id is null then
      quality_reasons := quality_reasons || public_set_reasons;
    end if;
  end if;

  v_quality_metrics := jsonb_build_object(
    'recordCount', candidate_count,
    'previousRecordCount', coalesce(current_publication.record_count, 0),
    'minimumRecordCount', required_record_count,
    'totalCapacity', candidate_capacity,
    'previousTotalCapacity', coalesce(current_publication.total_capacity, 0),
    'minimumTotalCapacity', required_capacity,
    'coordinateCount', candidate_coordinate_count,
    'coordinateCoverage', coordinate_coverage,
    'previousCoordinateCoverage', coalesce(round(previous_coordinate_coverage, 4), 0),
    'municipalityCount', candidate_municipality_count,
    'previousMunicipalityCount', coalesce(current_publication.municipality_count, 0)
  ) || jsonb_build_object(
    'publicCount', projected_public_count,
    'previousPublicCount', current_public_count,
    'minimumPublicCount', required_public_count,
    'publicMissingCount', public_missing_count,
    'maximumPublicMissingCount', allowed_public_missing_count,
    'publicSetGateOverrideId', public_set_override_id,
    'publicSetGateOverriddenReasons', case
      when public_set_override_id is null then '[]'::jsonb
      else to_jsonb(public_set_reasons)
    end
  );

  if cardinality(quality_reasons) > 0 then
    update app_v2.import_runs run
    set
      status = 'failed',
      publication_status = 'rejected',
      finished_at = p_finished_at,
      error_summary = 'Quality gates rejected publication',
      records_seen = p_records_seen,
      records_upserted = p_records_staged,
      pages_fetched = p_pages_fetched,
      last_successful_page = p_pages_fetched,
      last_successful_cursor = p_last_successful_cursor,
      missing_transitions_applied = false,
      missing_transitions_skipped_reason = 'publication rejected by quality gates',
      quality_gate_passed = false,
      quality_gate_reasons = quality_reasons,
      quality_metrics = v_quality_metrics
    where run.id = p_import_run_id;

    delete from app_v2.import_shelter_candidates candidate
    where candidate.import_run_id = p_import_run_id;

    return jsonb_build_object(
      'status', 'rejected',
      'qualityGatePassed', false,
      'qualityGateReasons', to_jsonb(quality_reasons),
      'qualityMetrics', v_quality_metrics
    );
  end if;

  -- Every gate passed. Spend the approval that lifted the public-set gate.
  if public_set_override_id is not null then
    update app_v2.public_set_gate_overrides approval
    set
      consumed_at = now(),
      consumed_by_import_run_id = p_import_run_id
    where approval.id = public_set_override_id;

    insert into app_v2.audit_events (
      actor_type, actor_identifier, entity_type, entity_id, event_type, payload
    ) values (
      'importer',
      p_import_run_id::text,
      'import_run',
      p_import_run_id,
      'public_set_gate_overridden',
      jsonb_build_object(
        'override_id', public_set_override_id,
        'reasons', to_jsonb(public_set_reasons),
        'previous_public_count', current_public_count,
        'projected_public_count', projected_public_count,
        'public_missing_count', public_missing_count
      )
    );
  end if;

  insert into app_v2.municipalities (code, slug, name, region_name)
  select
    candidate.municipality_code,
    min(candidate.municipality_slug),
    min(candidate.municipality_name),
    min(candidate.municipality_region_name)
  from app_v2.import_shelter_candidates candidate
  where candidate.import_run_id = p_import_run_id
  group by candidate.municipality_code
  on conflict (code) do update
  set
    name = excluded.name,
    region_name = excluded.region_name;

  insert into app_v2.shelters (
    municipality_id,
    slug,
    name,
    address_line1,
    postal_code,
    city,
    latitude,
    longitude,
    capacity,
    source_application_code,
    status,
    accessibility_notes,
    summary,
    import_state,
    last_seen_at,
    last_imported_at,
    canonical_source_name,
    canonical_source_reference
  )
  select
    municipality.id,
    candidate.slug,
    candidate.name,
    candidate.address_line1,
    candidate.postal_code,
    candidate.city,
    candidate.latitude,
    candidate.longitude,
    candidate.capacity,
    candidate.source_application_code,
    candidate.status,
    null,
    'Importeret fra Datafordeler BBR og DAR. Fysisk og operationel tilgængelighed er ikke dokumenteret af kilden.',
    'active',
    p_finished_at,
    p_finished_at,
    p_source_name,
    candidate.canonical_source_reference
  from app_v2.import_shelter_candidates candidate
  join app_v2.municipalities municipality on municipality.code = candidate.municipality_code
  where candidate.import_run_id = p_import_run_id
  on conflict (canonical_source_name, canonical_source_reference)
    where canonical_source_name is not null and canonical_source_reference is not null
  do update set
    municipality_id = excluded.municipality_id,
    slug = excluded.slug,
    name = excluded.name,
    address_line1 = excluded.address_line1,
    postal_code = excluded.postal_code,
    city = excluded.city,
    latitude = excluded.latitude,
    longitude = excluded.longitude,
    capacity = excluded.capacity,
    source_application_code = excluded.source_application_code,
    status = excluded.status,
    accessibility_notes = excluded.accessibility_notes,
    summary = excluded.summary,
    import_state = 'active',
    last_seen_at = excluded.last_seen_at,
    last_imported_at = excluded.last_imported_at;

  update app_v2.shelters shelter
  set
    import_state = 'missing_from_source',
    last_imported_at = p_finished_at
  where shelter.canonical_source_name = p_source_name
    and shelter.canonical_source_reference is not null
    and shelter.import_state = 'active'
    and not exists (
      select 1
      from app_v2.import_shelter_candidates candidate
      where candidate.import_run_id = p_import_run_id
        and candidate.canonical_source_reference = shelter.canonical_source_reference
    );

  get diagnostics missing_count = row_count;

  insert into app_v2.shelter_sources (
    shelter_id,
    import_run_id,
    source_name,
    source_url,
    source_type,
    source_reference,
    last_verified_at,
    imported_at,
    notes
  )
  select
    shelter.id,
    p_import_run_id,
    'Datafordeler BBR + DAR',
    'https://datafordeler.dk/dataoversigt/bygnings-og-boligregistret-bbr/bbr-graphql/',
    'official',
    candidate.canonical_source_reference,
    p_finished_at,
    p_finished_at,
    'BBR building enriched through DAR v3'
  from app_v2.import_shelter_candidates candidate
  join app_v2.shelters shelter
    on shelter.canonical_source_name = p_source_name
   and shelter.canonical_source_reference = candidate.canonical_source_reference
  where candidate.import_run_id = p_import_run_id
  on conflict (shelter_id, source_name, source_reference) do update
  set
    import_run_id = excluded.import_run_id,
    source_url = excluded.source_url,
    last_verified_at = excluded.last_verified_at,
    imported_at = excluded.imported_at,
    notes = excluded.notes;

  update app_v2.dataset_publications publication
  set
    is_current = false,
    superseded_at = p_finished_at
  where publication.source_name = p_source_name
    and publication.is_current = true;

  insert into app_v2.dataset_publications (
    source_name,
    import_run_id,
    previous_publication_id,
    is_current,
    record_count,
    total_capacity,
    coordinate_count,
    municipality_count,
    quality_metrics,
    published_by_type,
    published_by_identifier,
    published_at
  ) values (
    p_source_name,
    p_import_run_id,
    current_publication.id,
    true,
    candidate_count,
    candidate_capacity,
    candidate_coordinate_count,
    candidate_municipality_count,
    v_quality_metrics || jsonb_build_object('missingTransitions', missing_count),
    'importer',
    p_import_run_id::text,
    p_finished_at
  )
  returning id into new_publication_id;

  insert into app_v2.dataset_publication_shelters (
    publication_id,
    shelter_id,
    source_name,
    canonical_source_reference,
    municipality_code,
    municipality_slug,
    municipality_name,
    municipality_region_name,
    slug,
    name,
    address_line1,
    postal_code,
    city,
    latitude,
    longitude,
    capacity,
    source_application_code,
    status,
    accessibility_notes,
    summary,
    import_state,
    last_seen_at,
    last_imported_at
  )
  select
    new_publication_id,
    shelter.id,
    shelter.canonical_source_name,
    shelter.canonical_source_reference,
    municipality.code,
    municipality.slug,
    municipality.name,
    municipality.region_name,
    shelter.slug,
    shelter.name,
    shelter.address_line1,
    shelter.postal_code,
    shelter.city,
    shelter.latitude,
    shelter.longitude,
    shelter.capacity,
    shelter.source_application_code,
    shelter.status,
    shelter.accessibility_notes,
    shelter.summary,
    shelter.import_state,
    shelter.last_seen_at,
    shelter.last_imported_at
  from app_v2.shelters shelter
  join app_v2.municipalities municipality on municipality.id = shelter.municipality_id
  where shelter.canonical_source_name = p_source_name
    and shelter.canonical_source_reference is not null;

  update app_v2.import_runs run
  set
    status = 'succeeded',
    publication_status = 'published',
    publication_id = new_publication_id,
    finished_at = p_finished_at,
    error_summary = null,
    records_seen = p_records_seen,
    records_upserted = p_records_staged,
    pages_fetched = p_pages_fetched,
    last_successful_page = p_pages_fetched,
    last_successful_cursor = p_last_successful_cursor,
    missing_transitions_applied = true,
    missing_transitions_skipped_reason = null,
    quality_gate_passed = true,
    quality_gate_reasons = '{}'::text[],
    quality_metrics = v_quality_metrics
  where run.id = p_import_run_id;

  delete from app_v2.import_shelter_candidates candidate
  where candidate.import_run_id = p_import_run_id;

  with retained as (
    select
      publication.id,
      row_number() over (
        partition by publication.source_name
        order by publication.published_at desc, publication.created_at desc
      ) as recency_rank
    from app_v2.dataset_publications publication
    where publication.snapshot_available = true
  ), expired as (
    select retained.id
    from retained
    where retained.recency_rank > 3
  ), removed as (
    delete from app_v2.dataset_publication_shelters snapshot
    using expired
    where snapshot.publication_id = expired.id
    returning snapshot.publication_id
  )
  update app_v2.dataset_publications publication
  set snapshot_available = false
  where publication.id in (select distinct removed.publication_id from removed);

  return jsonb_build_object(
    'status', 'published',
    'publicationId', new_publication_id,
    'qualityGatePassed', true,
    'qualityGateReasons', '[]'::jsonb,
    'qualityMetrics', v_quality_metrics,
    'missingTransitions', missing_count
  );
end;
$$;
revoke all on function app_v2.publish_datafordeler_import_internal_v2(
  uuid, text, integer, integer, integer, text, timestamptz
) from public, anon, authenticated, service_role;

comment on function app_v2.publish_datafordeler_import_internal_v2(
  uuid, text, integer, integer, integer, text, timestamptz
) is
'Private atomic publisher behind publish_datafordeler_import_v3. Gates on staged totals and on the public set: the registrations that would be public after the run must be at least 97 % of those public now, and at most 2 % of those public now may be missing from the run, unless approve_public_set_drop_v1 approved it.';
