# Free release checks and observability

The operational setup uses only the repository's existing GitHub Actions, Vercel deployment and Supabase project.
No paid analytics, map or error-tracking product is required.

## Pull request and release checks

`.github/workflows/application-quality.yml` runs linting, TypeScript, unit/security contract tests, a fresh migration
replay, all database integrity tests, a production build and the complete Playwright browser story on every pull request.
The browser gate covers desktop Chromium, Firefox and WebKit plus mobile Chromium and iPhone-sized WebKit, and it
repeats on pushes to `main`.
The same workflow has a separate `dependency-audit` job that runs `npm audit --omit=dev --audit-level=high` for known high or critical vulnerabilities in production dependencies. No other job needs it, so it is not a merge gate. The workflow also runs every Monday at 05:23 UTC. On that weekly run (and on manual runs) the job also runs `npm audit --audit-level=critical`, which includes development tooling. A failed weekly run creates or updates one GitHub issue labelled `dependency-audit-alert`, and the next successful weekly run closes it.
The local HTTP test build disables only CSP's HTTPS-upgrade directives; ordinary production builds retain them.

The release job deliberately receives no `SUPABASE_SECRET_KEY`. It reads the public Supabase URL and publishable key
from the repository variables `NEXT_PUBLIC_SUPABASE_URL` and `NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY`, with the existing
same-named secrets as a compatibility fallback for trusted branches. Configure both repository variables so fork and
Dependabot pull requests can run the public read-only build; they are browser-visible values, not write credentials.

`.github/workflows/production-smoke.yml` checks the live homepage, public data health, the Adressevælger address search, nearby results, the full
national map boundary including Bornholm, municipality pages, detail pages and reporting validation. It is scheduled
twice an hour (minute 7 and 37) and also starts when a scheduled or manual run of the import or the quality workflow
has finished. GitHub starts scheduled runs late and skips most of them: from 2026-11-10 to 2026-12-14 the workflow,
then scheduled once an hour, ran 91 times with a median gap of 8.4 hours and a longest gap of 26.5 hours.
It also reads the service-only hourly metric counters for the last 24 hours. A failed run that was not started by
hand creates or updates one GitHub issue labelled `production-alert`, and the next successful run closes it. A
scheduled run that starts in the 03 UTC hour re-enables all three scheduled workflows (smoke, import and quality),
which resets GitHub's 60-day inactivity limit. Not every day has such a run. One within 60 days is enough.

`/api/health` returns the deployed Git SHA, deployment ID, build timestamp, current publication ID, monotonic public-data
revision, originating import run ID, public record count, data age, and the latest trusted operational heartbeat. It returns `503 degraded` when data is older than 48 hours, the public count
falls below the safety floor, publication provenance is inconsistent, required production identity is missing, the
trusted operational heartbeat is missing, failed or older than 36 hours (`trusted_operational_heartbeat_is_stale`), or
`RATE_LIMIT_HASH_SECRET` is missing or too short (`rate_limit_hash_secret_missing`). A heartbeat between 8 and 36
hours old is only a warning. The
production smoke compares the endpoint's SHA with the workflow's expected commit.
Each origin readiness request reads fresh database dependencies. Healthy responses may be reused by the CDN for at most
30 seconds and must then be revalidated; unhealthy responses are not cached. A failed database read cannot reuse an old
healthy application snapshot or freeze the age of the operational heartbeat.

Nearby accepts coordinates only in a bounded POST body. The landskort accepts only a bounded viewport with the current
data revision. Landskort, nearby, reports, errors and anonymous metrics use the shared database limiter; its HMAC key is
derived from the dedicated server-only `RATE_LIMIT_HASH_SECRET`, never the Supabase service key.

Only a successful server-side production smoke writes `app_v2.operational_heartbeats`. Browser metrics cannot write this
table or use `monitor_heartbeat`. The next run may tolerate only an old or missing operational heartbeat while it performs
the public recovery checks; every other degraded reason still fails. The new heartbeat is written only after those checks
pass, so a failed run cannot report itself healthy.

An external free HTTP monitor checks `/api/health` independently of GitHub. Because the endpoint includes heartbeat age,
the monitor also detects a scheduled workflow that never starts. Setup and recovery are documented in
[`../operations/external-monitoring.md`](../operations/external-monitoring.md).

## Privacy boundary

`app_v2.product_metrics_hourly` contains only hour, fixed event name, count, rounded duration total and duration sample
count. The public API roles cannot read or write it. The ingest endpoint accepts exactly `eventName` and optional
`durationMs`; any extra field is rejected. Local builds and preview deployments do not write metrics. Counters older
than 90 days are removed during the next increment.

The model deliberately has no columns for IP address, user, session, cookies, URL, search text, address or coordinates.
The MFA-protected `/admin/statistik` page reads only aggregates through the server-side service role: the 30-day totals and `app_v2.get_admin_statistics_v1`, which returns daily counts (Europe/Copenhagen) and weekly report and contact-case counts with median handling times, but no text or identities. The counters record actions, not unique visitors.

The visitor section on the same page reads aggregates from the Vercel Web Analytics API (`src/lib/analytics/web-analytics.ts`) with `WEB_ANALYTICS_TOKEN` and `WEB_ANALYTICS_TEAM_ID`. Nothing new is collected or stored. Vercel counts only visitors who accepted statistics, and its visitor totals are sums of daily visitors, so a person returning on another day counts again. Days are UTC. If the API fails, only that section shows an error.

Every production check posts one real `data_explanation_opened` event to prove that the write path works end to end, so that counter includes one synthetic event per run. From 2026-11-10 to 2026-12-14 that was about 79 events per 30 days, not the 720 an hourly run would give. The number follows the number of runs, so it rises if GitHub starts more of them. Subtract them when reading the counter.

## Emergency load shedding

Set `PRODUCT_METRICS_DISABLED=1` in the Vercel production environment and redeploy to stop every product-metric database write, including the metric rate-limit bucket. `/api/metrics` then answers `202` without touching the database, and the search keeps working. `scripts/monitor/product-metrics-health.mjs` will report missing aggregates while the switch is on; remove the variable and redeploy afterwards.

## Alarm threshold

The check reads the last 24 hours (`METRICS_HEALTH_WINDOW_HOURS`) and fails when any single hour in that window has
more than 25 technical errors (`METRICS_HEALTH_MAX_ERRORS`). It judges each hour on its own because the runs are many
hours apart: with the earlier two-hour window, 61 client errors in one hour on 2026-12-02 raised no alarm. One bad hour
keeps the check failing until that hour is more than 24 hours old, so the `production-alert` issue can stay open for up
to a day after a burst. Low or zero traffic is valid and does not trigger an alarm. Change `METRICS_HEALTH_MAX_ERRORS`
only after reviewing ordinary production volume.

## Accepted database advisor findings

The security advisor reports four owner-rights public views as of 2026-12-14 (it was five earlier). They are the explicit, column-limited public read
boundary over private base tables; changing the main shelter view to invoker rights would either break public reads or
expose the base tables. The four safe derived marker/sitemap views do use invoker rights. The advisor's authenticated
security-definer function warnings are also intentional: every such function repeats the stable GitHub identity,
allowlist, role and MFA checks inside the database.

The advisor also warns that anon can execute seven security-definer functions. They are intentional, narrow public reads
that return only data already public through `shelter_public_v2` or the public revision: `get_public_data_revision_v1`,
`resolve_public_shelter_slug_alias_v1`, `resolve_shelter_path_alias_v1`, `resolve_retired_shelter_v1`,
`retired_shelter_path_hashes_v1`, `public_plain_path_owner_ids_v1` and `public_shelters_in_postcode_v1`. The two retired-shelter functions apply the same
exclusion and override rules as the public view.

Password leak protection is not part of the public flow because public users do not have accounts and moderators sign
in through GitHub plus MFA. Performance notices for unused new indexes must be reviewed after representative production
traffic; they are not evidence that an index is currently safe to delete. The two unindexed legacy `public.sheltersv2`
foreign keys are outside the active `app_v2` application and importer boundary. The unindexed foreign key
`privacy_contact_cases_reviewed_by_fkey` is accepted too: the table holds few rows, and the key is only followed when
a moderator account is deleted.

**Accepted while the project is on the Free plan (2026-11-11):** "Leaked password protection disabled" (Supabase Auth). Supabase offers the check against HaveIBeenPwned on the Pro plan and above only, so it cannot be switched on here. The only accounts are the moderators, and every admin page and action requires MFA (aal2), so a leaked password alone does not give access. Switch it on if the project moves to a paid plan.
