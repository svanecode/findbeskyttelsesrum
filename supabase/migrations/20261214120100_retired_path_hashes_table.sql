-- The 410 list is read from a small table instead of being computed per call.
--
-- retired_shelter_path_hashes_v1 (20261110120100:94-141) joins every removed
-- registration with eligibility, overrides, exclusions and three path sources,
-- and reads the readable-path view (a window over every public registration)
-- to leave out live paths. It takes about 578 ms uncontended and is the only
-- source of statement timeouts in production: about 22 a day against the anon
-- limit of 3 seconds (review of 14 December 2026). The app reads the list from
-- every server instance, at most every 10 minutes.
--
-- The list changes only when a publication, a rollback, a moderation decision
-- or the path history changes. It is now written at those moments into
-- app_v2.retired_shelter_path_hashes, and the anon function reads that table.
-- Same name, signature, column and grants, so the app needs no change.
--
-- What keeps the table current, all inside the transaction that changes data:
--   - a publication or a rollback, through the publication ledger trigger,
--     which fires once after the importer's deferral window has closed, as
--     the municipality summary does (20260824070202),
--   - a moderation decision, through the triggers on exclusions and overrides,
--   - a change to the usage code allowlist or a direct change to shelters,
--   - refresh_shelter_path_aliases_v1, which calls the refresh as its last
--     step, and any other write to the two path histories.
--
-- Not covered: an override whose effective_from or effective_until passes
-- without any write. The table then follows at the next daily import. The 410
-- page itself (resolve_retired_shelter_v1) still decides live, so a stale hash
-- can never show an excluded address.

create table if not exists app_v2.retired_shelter_path_hashes (
  path_hash text primary key check (path_hash ~ '^[0-9a-f]{64}$'),
  added_at timestamptz not null default now()
);

alter table app_v2.retired_shelter_path_hashes enable row level security;

-- No policy for anon or authenticated: they read through the security definer
-- function only.
revoke all on table app_v2.retired_shelter_path_hashes from public, anon, authenticated;
grant select, insert, update, delete on table app_v2.retired_shelter_path_hashes to service_role;

comment on table app_v2.retired_shelter_path_hashes is
'SHA-256 hashes of the paths that answer 410, written by refresh_retired_shelter_path_hashes_v1 and read by retired_shelter_path_hashes_v1. Private, service role only.';

-- The logic of 20261110120100_retired_shelters_leave_live_paths.sql:94-141,
-- unchanged, under a new private name. It is the single definition of what
-- the table must hold.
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

comment on function app_v2.compute_retired_shelter_path_hashes_v1() is
'Computes the 410 list from the base tables (the former body of retired_shelter_path_hashes_v1). Service role only. Slow, so it is called by the refresh, not by the site.';

-- Writes the difference only, so a refresh that changes nothing writes nothing
-- and readers are never blocked. Refreshes are serialized on their own
-- advisory lock, taken before the list is computed: a refresh that waited
-- computes from the data the earlier one committed. The lock is separate from
-- the publication lock, so a moderation decision does not wait for an import.
create or replace function app_v2.refresh_retired_shelter_path_hashes_v1()
returns integer
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_removed integer;
  v_added integer;
begin
  perform pg_advisory_xact_lock(hashtextextended('app_v2:retired-shelter-path-hashes', 0));

  -- One statement, so the list is computed once.
  with computed as materialized (
    select distinct fresh.path_hash
    from app_v2.compute_retired_shelter_path_hashes_v1() fresh
    where fresh.path_hash is not null
  ), removed as (
    delete from app_v2.retired_shelter_path_hashes stored
    where not exists (
      select 1 from computed where computed.path_hash = stored.path_hash
    )
    returning 1
  ), added as (
    insert into app_v2.retired_shelter_path_hashes (path_hash)
    select computed.path_hash from computed
    on conflict (path_hash) do nothing
    returning 1
  )
  select (select count(*) from removed)::integer, (select count(*) from added)::integer
  into v_removed, v_added;

  return v_removed + v_added;
end;
$$;

revoke all on function app_v2.refresh_retired_shelter_path_hashes_v1() from public, anon, authenticated;
grant execute on function app_v2.refresh_retired_shelter_path_hashes_v1() to service_role;

comment on function app_v2.refresh_retired_shelter_path_hashes_v1() is
'Rewrites retired_shelter_path_hashes to match compute_retired_shelter_path_hashes_v1 and returns the number of hashes removed and added. Service role only.';

-- The public function now reads the table. Name, signature, result column and
-- grants are those of 20261110120100.
create or replace function app_v2.retired_shelter_path_hashes_v1()
returns table (path_hash text)
language sql
stable
security definer
set search_path = ''
as $$
  select stored.path_hash from app_v2.retired_shelter_path_hashes stored;
$$;

revoke all on function app_v2.retired_shelter_path_hashes_v1() from public;
grant execute on function app_v2.retired_shelter_path_hashes_v1() to anon, authenticated, service_role;

comment on function app_v2.retired_shelter_path_hashes_v1() is
'SHA-256 hashes of every path of removed registrations that answers 410, leaving out paths a public registration owns today. Read from retired_shelter_path_hashes, which the database rewrites whenever the list can change.';

-- Statement trigger for the tables that decide the list. While the importer or
-- a rollback has its deferral window open (app_v2.quality_gate_passed, set by
-- publish_datafordeler_import_internal_v3 and the rollback), the intermediate
-- statements are skipped. Both end with a publication-ledger statement after
-- the window has closed, and that one refreshes the list once. The path
-- history refresh below defers its own two writes the same way, with its own
-- flag, and refreshes once at its end.
create or replace function app_v2.refresh_retired_shelter_path_hashes_trigger_v1()
returns trigger
language plpgsql
volatile
security definer
set search_path = ''
as $$
begin
  if current_setting('app_v2.quality_gate_passed', true) = 'true'
    or current_setting('app_v2.retired_path_hashes_deferred', true) = 'true' then
    return null;
  end if;

  perform app_v2.refresh_retired_shelter_path_hashes_v1();
  return null;
end;
$$;

revoke all on function app_v2.refresh_retired_shelter_path_hashes_trigger_v1()
from public, anon, authenticated;

drop trigger if exists app_v2_refresh_retired_path_hashes_from_publications on app_v2.dataset_publications;
create trigger app_v2_refresh_retired_path_hashes_from_publications
after insert or update or delete on app_v2.dataset_publications
for each statement execute function app_v2.refresh_retired_shelter_path_hashes_trigger_v1();

drop trigger if exists app_v2_refresh_retired_path_hashes_from_exclusions on app_v2.shelter_exclusions;
create trigger app_v2_refresh_retired_path_hashes_from_exclusions
after insert or update or delete on app_v2.shelter_exclusions
for each statement execute function app_v2.refresh_retired_shelter_path_hashes_trigger_v1();

drop trigger if exists app_v2_refresh_retired_path_hashes_from_overrides on app_v2.shelter_overrides;
create trigger app_v2_refresh_retired_path_hashes_from_overrides
after insert or update or delete on app_v2.shelter_overrides
for each statement execute function app_v2.refresh_retired_shelter_path_hashes_trigger_v1();

drop trigger if exists app_v2_refresh_retired_path_hashes_from_eligibility on app_v2.application_code_eligibility;
create trigger app_v2_refresh_retired_path_hashes_from_eligibility
after insert or update or delete on app_v2.application_code_eligibility
for each statement execute function app_v2.refresh_retired_shelter_path_hashes_trigger_v1();

-- Direct changes to shelters outside a publication are rare (owner SQL). The
-- importer and the rollback write shelters only inside the deferral window.
drop trigger if exists app_v2_refresh_retired_path_hashes_from_shelters on app_v2.shelters;
create trigger app_v2_refresh_retired_path_hashes_from_shelters
after insert or update or delete on app_v2.shelters
for each statement execute function app_v2.refresh_retired_shelter_path_hashes_trigger_v1();

-- The two path histories name the paths a removed registration has had.
-- shelter_slug_aliases has had no writer since 20260822061531, the trigger is
-- there so that a manual correction cannot be forgotten.
drop trigger if exists app_v2_refresh_retired_path_hashes_from_slug_aliases on app_v2.shelter_slug_aliases;
create trigger app_v2_refresh_retired_path_hashes_from_slug_aliases
after insert or update or delete on app_v2.shelter_slug_aliases
for each statement execute function app_v2.refresh_retired_shelter_path_hashes_trigger_v1();

drop trigger if exists app_v2_refresh_retired_path_hashes_from_path_aliases on app_v2.shelter_path_aliases;
create trigger app_v2_refresh_retired_path_hashes_from_path_aliases
after insert or update or delete on app_v2.shelter_path_aliases
for each statement execute function app_v2.refresh_retired_shelter_path_hashes_trigger_v1();

-- The path history refresh writes shelter_path_aliases twice. It defers the
-- trigger for both writes and rewrites the 410 list once as its last step.
-- Otherwise identical to
-- 20261110120300_path_alias_refresh_takes_publication_lock.sql.
create or replace function app_v2.refresh_shelter_path_aliases_v1()
returns table (opened integer, closed integer)
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_now timestamptz := timezone('utc', now());
  v_opened integer;
  v_closed integer;
begin
  perform pg_advisory_xact_lock(hashtextextended('app_v2:datafordeler-publication', 0));
  perform set_config('app_v2.retired_path_hashes_deferred', 'true', true);

  with current_paths as (
    select path_slug, shelter_id from app_v2.shelter_readable_path_v1
  ), upserted as (
    insert into app_v2.shelter_path_aliases as alias (path_slug, shelter_id, valid_from, valid_to)
    select path_slug, shelter_id, v_now, null from current_paths
    on conflict (path_slug) do update
      set shelter_id = excluded.shelter_id,
          valid_from = case
            when alias.shelter_id <> excluded.shelter_id or alias.valid_to is not null then v_now
            else alias.valid_from
          end,
          valid_to = null
      -- A path only changes registration when its current owner no longer has
      -- it: the owner has left the public view or moved to another address
      -- (or the alias was already closed).
      where alias.valid_to is not null
        or (
          alias.shelter_id <> excluded.shelter_id
          and not exists (
            select 1 from app_v2.shelter_readable_path_v1 owner_path
            where owner_path.path_slug = alias.path_slug
              and owner_path.shelter_id = alias.shelter_id
          )
        )
    returning 1
  )
  select count(*)::integer into v_opened from upserted;

  update app_v2.shelter_path_aliases alias
  set valid_to = v_now
  where alias.valid_to is null
    and not exists (
      select 1
      from app_v2.shelter_readable_path_v1 current_path
      where current_path.path_slug = alias.path_slug
        and current_path.shelter_id = alias.shelter_id
    );
  get diagnostics v_closed = row_count;

  perform set_config('app_v2.retired_path_hashes_deferred', 'false', true);
  perform app_v2.refresh_retired_shelter_path_hashes_v1();

  return query select v_opened, v_closed;
end;
$$;

revoke all on function app_v2.refresh_shelter_path_aliases_v1() from public, anon, authenticated;
grant execute on function app_v2.refresh_shelter_path_aliases_v1() to service_role;

-- Fill the table. From here on the triggers keep it current.
select app_v2.refresh_retired_shelter_path_hashes_v1();
