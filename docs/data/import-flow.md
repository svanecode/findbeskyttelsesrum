# Import Flow

## Active production flow

The authoritative importer lives in `tools/datafordeler-importer` and runs every day from `.github/workflows/datafordeler-import.yml` (scheduled at 03:23 UTC, started later by GitHub). It reads BBR buildings and enriches them with DAR addresses. The public application reads the resulting `app_v2` public views.

## Safe publication sequence

1. Create an `app_v2.import_runs` lifecycle row with `publication_status = staging`.
2. Fetch a stable Datafordeler snapshot page by page.
3. Upsert normalized rows into the private `app_v2.import_shelter_candidates` table.
4. Persist the cursor and counters only after each complete staging batch succeeds.
5. Mark `source_scan_complete = true` only after a complete uncapped traversal has durably checkpointed its final source page.
6. Call `app_v2.publish_datafordeler_import_v3(...)` with both the raw BBR/DAR counters and the staged-row count.
7. In one database transaction, the publication function:
   - serializes publication with an advisory transaction lock;
   - verifies unique row counts, source counters, and the BBR-to-DAR mapping ratio;
   - compares record count, total capacity, coordinate coverage, and municipality coverage with the current known-good publication;
   - rejects suspicious data without touching `app_v2.shelters`;
   - otherwise promotes the complete candidate set, reconciles missing rows, records provenance, creates a retained snapshot, and advances the publication ledger.
8. Delete staging rows after publication, rejection, or an intentionally capped run.
9. Run public read-model, parity, and production smoke checks.

Failed and interrupted technical runs never change the public shelter baseline. Their staging rows are retained temporarily so `--resume-latest` can copy the checkpointed candidate set into a continuation run. A quality-rejected run is marked `rejected`, has its staging rows deleted, and cannot be selected as a resume source. A completed continuation is safe to publish because the database validates the accumulated staging set as a whole.

Failed staging sets expire after 14 days and are pruned when a new run starts, keeping storage bounded on the free database plan.

If source traversal is complete but the atomic publication call fails technically, `--finalize-latest` selects the run with the service-only `get_latest_completed_datafordeler_import_v1()` and publishes exactly that run with `retry_completed_datafordeler_publication_v1(uuid)`. Replaying it returns the original result. (The earlier combined `retry_latest_completed_datafordeler_publication_v1()` is retired and revoked.) It never contacts Datafordeler and only accepts a failed staging run whose explicit completion flag, counters, checkpoint and retained candidate count all agree. Partial and quality-rejected runs are ineligible.

## Derived steps after publication

After a normal import (`--write`, including `--resume-latest`) that publishes, the importer refreshes two derived tables. They run after the publication transaction has committed, so a failure here never changes the published dataset. It is logged as a warning and recorded in the run summary as `derived.path_aliases` and `derived.postal_areas` (`ok` or `failed`). `--finalize-latest` refreshes the path history and the postcodes from registrations too, but skips the DAR postcode lookup, because a recovery has no Datafordeler credentials. A dataset rollback from the admin does not run them, so they follow at the next import. Since 2026-12-14 the workflow step "Kontrollér afledte trin efter publicering" reads `derived` from the summary after the post-write checks and fails the run when a step is not `ok`, so a scheduled run then raises the import alert. The published dataset is still unchanged by such a failure.

1. **Readable path history** (`refresh_shelter_path_aliases_v1()`): records today's readable path of every public registration in `app_v2.shelter_path_aliases` and closes paths that are no longer current (`valid_to`). Earlier paths then redirect to today's path; paths of registrations removed from BBR answer 410.
2. **Postcodes from registrations** (`refresh_postal_areas_from_registrations_v1()`): sets the mean position of the public registrations in each postcode in `app_v2.postal_areas` and adds their municipality codes. Codes accumulate and are never removed, so a postcode across a municipal border keeps the codes from both sides.
3. **Postcodes from DAR** (`upsert_dar_postal_areas_v1(jsonb)`): the importer reads DAR postcodes and samples up to 5 pages of 100 house numbers for municipality codes. A postcode that already has a position and municipality codes is looked up again only every 30th day (when `int(postnr) % 30` matches a day number derived from the snapshot date). DAR codes are added to every postcode; a DAR address supplies the position only for postcodes without public registrations. Postcodes with a position outside Denmark are skipped.

## Quality gates

A publication is rejected when any of these conditions fail:

- staged unique rows must equal the importer's source counter;
- linked DAR rows must equal the staged source counter;
- fetched, eligible, linked, missing, failed, and warning counters must be internally consistent;
- at least 98% of eligible BBR rows must link to DAR;
- after the first v3 publication, mapping coverage may not fall more than one percentage point and can never fall below 98%;
- at least 500 rows and at least 80% of the current record count;
- at least 80% of the current total capacity;
- at least 35% coordinate coverage and no drop above five percentage points;
- at least 80% of the current municipality coverage.

The rejected run, metrics, and Danish rejection reasons remain available in the private `/admin/drift` view. The current publication remains unchanged.

## Rollback

The three latest imported-baseline snapshots are retained in `app_v2.dataset_publication_shelters`. An allowlisted owner with MFA can restore a retained imported source baseline from `/admin/drift`. The restore is atomic, rechecks owner authorization in the database, preserves editorial overrides and exclusions, creates a new publication entry, and writes an audit event. The `/admin/drift` server action checks owner role and MFA and then calls `rollback_dataset_publication_as_owner_v1(uuid, uuid)` with the service role, because the signed-in role's 8-second statement timeout can stop a large restore. `service_role` has a 60-second statement timeout (migration `20261101120100`), and the function checks again that the account is an active owner.

## CLI

From `tools/datafordeler-importer`:

```bash
uv run python sync_shelters_graphql.py --dry-run --max-pages 1 --summary import-summary.json
uv run python sync_shelters_graphql.py --write --summary import-summary.json
uv run python sync_shelters_graphql.py --write --resume-latest --summary import-summary.json
uv run python sync_shelters_graphql.py --finalize-latest --summary import-summary.json
```

Write and resume modes require `DATAFORDELER_API_KEY`, `SUPABASE_URL`, and the server-only `SUPABASE_SECRET_KEY`. Finalization requires only the two Supabase values because it reuses an already completed source scan. A privileged key must never use a `NEXT_PUBLIC_*` name.

## Free operations

The flow uses the existing Supabase database and GitHub Actions only. A failed scheduled run opens or updates a GitHub issue labelled `data-import-alert`, and the next successful scheduled run closes it automatically.

## Schedule

The import is scheduled once a day at 03:23 UTC (it was 04:00 until 2026-12-14, moved off the busy start of the hour). GitHub started the 04:00 run a median of 8.8 hours (November 2026) to 14.9 hours (December 2026) after its scheduled time, and one failed run then put the data age at about 50 hours against the 48 hour health limit (15 November and 7 December).

A second daily run was considered in the review of 14 December 2026 and rejected. Every publication bumps the public data revision, so two runs a day would rebuild the web app's per-revision caches twice and make crawlers re-read the detail pages twice, against the Free plan's limits. Each publication also creates a snapshot and only the three latest are kept, so the rollback history would cover about a day and a half instead of three days. After a failed run, start the import by hand instead.
