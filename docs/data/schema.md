# Data Schema

## Active boundary

The live application and importer use `app_v2`. Anonymous reads are limited to explicit public views and read-only RPC functions. Base tables, quarantine data, snapshots, moderation data, and audit data are private.

## Core tables

- `municipalities`: code-backed municipality identity and public metadata.
- `shelters`: stable canonical source rows and the current imported baseline.
- `shelter_slug_aliases`: private redirect history from the address-based URLs that existed before permanent route identities.
- `shelter_path_aliases`: private history of every readable detail path (`/beskyttelsesrum/ryesgade-18-8000-aarhus-c`) a registration has had, with `valid_from` and `valid_to` (null for today's path). Refreshed by `refresh_shelter_path_aliases_v1()` after each publication.
- `retired_shelter_path_hashes`: private stored 410 list, one SHA-256 hash per path that answers 410. The database rewrites it whenever the list can change, see "The 410 list" below.
- `postal_areas`: private list of all Danish postcodes for the address search, with name, municipality codes, a position and `position_source` (`registrations` or `dar_address`). `has_registrations` is true when public registrations with a coordinate inside Denmark give the position. The public view `postal_area_public_v1` exposes rows that have a position.
- `shelter_sources`: official provenance and last verification.
- `import_runs`: checkpoints, explicit source-completion state, BBR/DAR mapping counters, failures, publication result, and quality metrics.
- `import_shelter_candidates`: private per-run quarantine, deleted after a terminal non-resumable result.
- `dataset_publications`: immutable publication ledger with one current version per source.
- `dataset_publication_shelters`: retained importer-owned snapshots for rollback.
- `public_set_gate_overrides`: private one-time owner approvals that let one publication through the public-set quality gate, each with a reason, an expiry and the run that spent it.
- `shelter_overrides`: reviewed manual corrections applied at the public read boundary. Active location-text overrides are currently blocked.
- `shelter_exclusions`: durable manual and migrated exclusions.
- `shelter_reports`: private public-feedback workflow.
- `privacy_contact_cases`: private mail-free contact cases, deadlines and access-key digests.
- `privacy_contact_messages`: private two-way case messages linked to a contact case.
- `moderator_accounts`: stable OAuth-subject allowlist and owner/moderator role.
- `audit_events`: append-only operational audit trail.
- `application_code_eligibility`: explicit BBR usage-code allowlist.
- `rate_limit_buckets`: short-lived HMAC-keyed API rate limits without raw client addresses.
- `product_metrics_hourly`: private hourly counters for a fixed event allowlist, without user or location fields.
- `operational_heartbeats`: private service-written production heartbeats, separated from untrusted browser metrics.
- `municipality_summary_public_v1`: small RLS-protected aggregate refreshed in the same transaction as public-data changes.
- `public_data_revisions`: private monotonic cache revision linked to the current dataset publication.

## Public reads

The app reads the views `shelter_public_v2`, `country_marker_public_v2`, `sitemap_shelter_public_v2`, `municipality_public_v2`, `postal_area_public_v1`, `application_code_public` and `public_data_stats_v1`, and the table `municipality_summary_public_v1`. Public shelter rows must be active, published, capacity-eligible, application-code eligible, and not excluded. Active manual overrides take precedence at read time. Municipality and global public totals are served from the 98-row aggregate rather than rescanning all registrations on each request.

The map and the nearby search call no database function per request. Since #100 the app reads `country_marker_public_v2` once per data revision and computes map cells, clusters and nearby tiles itself (`src/lib/maps/country-map-features.ts`, see `country-map.md`). `get_nearby_shelters_public_v2` is still granted to anon and is the fallback behind `/api/app-v2/nearby/grouped`. `get_country_map_features_public_v1` is retired: the function still exists so that an app rollback past #100 can be supported, but execute is revoked from anon and authenticated (migration `20261214120400`).

Public read functions, all callable by anon:

- `get_public_data_revision_v1()`: the current public data revision and its publication. Every cache key in the app is built from it.
- `public_shelters_in_postcode_v1(postal_code)`: the public registrations in one postcode, the same rows as `shelter_public_v2` filtered on postcode, found through the partial index `app_v2_shelters_postal_code_idx`.
- `public_plain_path_owner_ids_v1(postal_code)`: the ids of the registrations that own the plain readable path, for one postcode or, without an argument, for all (the sitemap).
- `resolve_shelter_path_alias_v1`, `resolve_public_shelter_slug_alias_v1`, `resolve_retired_shelter_v1` and `retired_shelter_path_hashes_v1`: path lookups, described below.

`shelter_readable_path_v1` is a private view (service role only) that gives every public registration its readable path of today. The path functions read it, the app does not.

A detail page has two kinds of path. The stable path (`registrering-<uuid without hyphens>`) is built from the immutable shelter UUID and never changes. The readable path is built from address, postcode and city (`readable_shelter_base_slug_v1`, mirrored by `src/lib/shelter-public-url.ts`) and is the canonical URL, so it changes when BBR changes the address. When several public registrations share an address, the current owner of the plain path keeps it while it stays public, and the others get a six-character id suffix. Stable paths, earlier readable paths (`resolve_shelter_path_alias_v1`) and older importer slugs (`shelter_slug_aliases`) redirect permanently to today's readable path, and only while the target still passes the public read boundary.

A registration removed from BBR (`missing_from_source`) answers 410 with its last known address through `resolve_retired_shelter_v1` and `retired_shelter_path_hashes_v1`. Both apply the same exclusions (`is_shelter_excluded_v1`) and active overrides as `shelter_public_v2`, so an excluded address never reappears there. Both leave out a path that a public registration owns today.

### The 410 list

`retired_shelter_path_hashes_v1()` reads the table `retired_shelter_path_hashes` and answers in under a millisecond. Until migration `20261214120100` it computed the list on every call, which took about 578 ms in production and caused the statement timeouts for anon. The rules live in the private function `compute_retired_shelter_path_hashes_v1()`. `refresh_retired_shelter_path_hashes_v1()` writes the difference between the computed list and the table, and it runs inside the same transaction as the change in these cases:

- a publication or a rollback, through a trigger on `dataset_publications` that fires once, after the importer's deferral window has closed,
- a moderation decision, through triggers on `shelter_exclusions` and `shelter_overrides`,
- a change to `application_code_eligibility`, a direct change to `shelters`, or a write to `shelter_slug_aliases` or `shelter_path_aliases`,
- `refresh_shelter_path_aliases_v1()`, as its last step.

One case is not covered. An override whose `effective_from` or `effective_until` passes without any write reaches the table at the next daily import. The 410 page itself decides live through `resolve_retired_shelter_v1`, so a stale hash cannot show an excluded address.

After an owner rollback, a registration first imported after the restored dataset is `missing_from_source` although BBR has not removed it. `is_set_aside_by_rollback_v1` recognises it (the current publication is a rollback and the registration is not in its snapshot), and both 410 lookups leave it out until the next import (migration `20261214120300`). Its address answers 404 in the meantime.

## Publication and operations functions

- `publish_datafordeler_import_v3`: service-role-only entry point for publication. It checks the source snapshot chronology and calls the private `publish_datafordeler_import_internal_v3` (BBR/DAR mapping gate), which calls the private `publish_datafordeler_import_internal_v2` (gates on staged totals, the public-set gate and the atomic promotion).
- Public-set gate (migration `20261214120000`): before promotion the publisher counts the candidates that would pass `shelter_public_v2`. The publication is rejected when that count is below 97 % of the registrations public today, or when more than 2 % of the registrations public today are absent from the run. The gate is off when nothing is public today, which covers the very first publication. The counts are stored in the quality metrics as `publicCount`, `previousPublicCount`, `minimumPublicCount`, `publicMissingCount` and `maximumPublicMissingCount`.
- `approve_public_set_drop_v1(reason, valid_hours)`: service-role-only manual override of the public-set gate. It approves one publication within 1 to 72 hours (default 24), lifts no other gate, is spent only by a run that is actually published, and is written to `audit_events`.
- `publish_datafordeler_import_v2`: retired compatibility signature that always rejects direct publication.
- `copy_datafordeler_import_candidates_v1`: service-role-only safe resume helper.
- `get_latest_completed_datafordeler_import_v1` and `retry_completed_datafordeler_publication_v1(uuid)`: service-role-only selection and idempotent finalization of one fully staged source scan after a technical publication failure. The combined `retry_latest_completed_datafordeler_publication_v1` is retired.
- `get_import_operations_v1`: minimal MFA-protected operational overview.
- `refresh_shelter_path_aliases_v1()`: service-role-only refresh of the readable path history, run by the importer after each publication. It holds the publication lock and ends by refreshing the 410 list.
- `refresh_postal_areas_from_registrations_v1()`: service-role-only refresh of postcode positions and municipality codes from the public registrations, run by the importer after each publication. It uses only coordinates inside Denmark (latitude 54 to 58, longitude 7 to 16) and clears a position that came from registrations when no such registration remains in the postcode.
- `upsert_dar_postal_areas_v1(rows)`: service-role-only upsert of postcodes from DAR. It writes the DAR position only where registrations do not give one.
- `rollback_dataset_publication_as_owner_v1`: service-role-only atomic restore with audit event, called by the MFA-checked admin server action with the owner's account id. It rechecks that the account is an active owner. `rollback_dataset_publication_v1` is a thin wrapper for the signed-in aal2 owner, still limited by the session timeout (8 seconds for `authenticated`). The app no longer calls it.
- `record_product_metric_v1`: service-only atomic increment of a privacy-safe hourly counter.
- `get_product_metrics_summary_v1`: service-only aggregate for the MFA-protected operations view.
- `get_product_metrics_health_v1`: service-only short-window aggregate for scheduled alerts.
- `record_operational_heartbeat_v1`: service-only trusted heartbeat writer.
- `get_operational_health_v1`: service-only semantic heartbeat status for `/api/health`.
- `redact_expired_personal_data_v1`: daily bounded-retention cleanup for reports, contact cases, audit, metrics, and heartbeats.
- `finalize_datafordeler_import`: retained as a denied legacy compatibility signature that always raises.

## Access boundary

`SUPABASE_SECRET_KEY` and `RATE_LIMIT_HASH_SECRET` are separate server-only values. Public clients use the publishable/anonymous key and explicit views. Contact forms call same-origin Next.js POST routes, and browsers have no direct grants on contact tables or RPCs. The Next.js admin uses the signed-in user's Supabase session, and every private RPC repeats authorization in the database. Dataset rollback is the exception. The `/admin/drift` server action (`src/app/admin/drift/actions.ts`) checks the owner role and MFA, then calls `rollback_dataset_publication_as_owner_v1` with the service role, because the signed-in session's 8-second statement timeout can stop a large restore. The database checks the owner again.
