import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import test from "node:test";

const detailPageUrl = new URL("../src/app/beskyttelsesrum/[slug]/page.tsx", import.meta.url);
const nearbyPageUrl = new URL("../src/app/naer-dig/client.tsx", import.meta.url);
const nearbyApiUrl = new URL("../src/app/api/app-v2/nearby/grouped/route.ts", import.meta.url);
const dataPageUrl = new URL("../src/app/om-data/page.tsx", import.meta.url);
const homePageUrl = new URL("../src/app/page.tsx", import.meta.url);
const addressSearchUrl = new URL("../src/components/AddressSearch.tsx", import.meta.url);
const reportFormUrl = new URL("../src/components/ReportShelterIssue.tsx", import.meta.url);
const reportApiUrl = new URL("../src/app/api/app-v2/shelter-reports/route.ts", import.meta.url);
const privacyContactApiUrls = [
  new URL("../src/app/api/app-v2/privacy-contact/cases/route.ts", import.meta.url),
  new URL("../src/app/api/app-v2/privacy-contact/cases/messages/route.ts", import.meta.url),
  new URL("../src/app/api/app-v2/privacy-contact/cases/status/route.ts", import.meta.url),
];
const clientErrorApiUrl = new URL("../src/app/api/errors/route.ts", import.meta.url);
const proxyUrl = new URL("../src/proxy.ts", import.meta.url);
const privacyPageUrl = new URL("../src/app/privatliv/page.tsx", import.meta.url);
const footerUrl = new URL("../src/components/GlobalFooter.tsx", import.meta.url);
const countryMapUrl = new URL("../src/app/kort/country-map.tsx", import.meta.url);
const countryMapPageUrl = new URL("../src/app/kort/page.tsx", import.meta.url);
const municipalityMapUrl = new URL("../src/app/kommune/[slug]/kommune-map.tsx", import.meta.url);
const healthApiUrl = new URL("../src/app/api/health/route.ts", import.meta.url);
const livenessApiUrl = new URL("../src/app/api/health/live/route.ts", import.meta.url);
const manifestUrl = new URL("../public/site.webmanifest", import.meta.url);
const layoutUrl = new URL("../src/app/layout.tsx", import.meta.url);
const nextConfigUrl = new URL("../next.config.js", import.meta.url);
const mapProviderUrl = new URL("../src/lib/maps/provider.js", import.meta.url);
const mapFallbackUrl = new URL("../src/components/MapUnavailableNotice.tsx", import.meta.url);
const countryMarkerApiUrl = new URL("../src/app/api/country-shelters/route.ts", import.meta.url);
const municipalityExperienceUrl = new URL("../src/app/kommune/[slug]/kommune-experience.tsx", import.meta.url);
const municipalityOverviewUrl = new URL("../src/app/kommune/page.tsx", import.meta.url);
const appV2QueryModulesUrl = new URL("../src/lib/supabase/queries/", import.meta.url);

/** Source of every app_v2 query module (CODE-03 split app-v2-queries.ts by domain). */
async function readAppV2Queries() {
  const names = (await readdir(appV2QueryModulesUrl)).filter((name) => name.endsWith(".ts")).sort();
  const sources = await Promise.all(names.map((name) => readFile(new URL(name, appV2QueryModulesUrl), "utf8")));
  return sources.join("\n");
}
const adminPageUrl = new URL("../src/app/admin/page.tsx", import.meta.url);
const adminActionsUrl = new URL("../src/app/admin/actions.ts", import.meta.url);
const adminOperationsPageUrl = new URL("../src/app/admin/drift/page.tsx", import.meta.url);
const adminOperationsActionsUrl = new URL("../src/app/admin/drift/actions.ts", import.meta.url);
const adminAuthUrl = new URL("../src/lib/moderation/auth.ts", import.meta.url);
const adminMfaUrl = new URL("../src/app/admin/mfa/mfa-panel.tsx", import.meta.url);
const authCallbackUrl = new URL("../src/app/auth/callback/route.ts", import.meta.url);
const searchContextUrl = new URL("../src/lib/nearby/search-context.ts", import.meta.url);
const errorSanitizerUrl = new URL("../src/lib/errors/sanitize-client-error.ts", import.meta.url);
const publicUrlUrl = new URL("../src/lib/shelter-public-url.ts", import.meta.url);
const playwrightConfigUrl = new URL("../playwright.config.ts", import.meta.url);
const applicationQualityWorkflowUrl = new URL("../.github/workflows/application-quality.yml", import.meta.url);

test("public shelter pages do not display internal review statuses", async () => {
  const publicUi = `${await readFile(detailPageUrl, "utf8")}\n${await readFile(nearbyPageUrl, "utf8")}`;

  assert.doesNotMatch(publicUi, /Afventer gennemgang/);
  assert.doesNotMatch(publicUi, /Midlertidigt lukket/);
  assert.doesNotMatch(publicUi, />Status:</);
  assert.doesNotMatch(publicUi, />Status</);
});

test("data overview uses bounded aggregate read models", async () => {
  const dataPage = await readFile(dataPageUrl, "utf8");

  assert.match(dataPage, /getAppV2PublicMunicipalitySummaryCount/);
  assert.match(dataPage, /getAppV2PublicDataStats/);
  assert.match(dataPage, /getAppV2PublicDataFunnel/);
  assert.match(dataPage, /Aktive rækker fra datakilden/);
  assert.match(dataPage, /Med koordinater på landskortet/);
  assert.doesNotMatch(dataPage, /getLatestSuccessfulAppV2ImportRun/);
  assert.doesNotMatch(dataPage, /AppV2ImportRunSummary/);
});

test("the homepage does not contain the removed personal example address", async () => {
  const addressSearch = await readFile(addressSearchUrl, "utf8");

  assert.doesNotMatch(addressSearch, /Elsted Byvej/i);
  assert.match(addressSearch, /Adresse, by eller postnummer/);
});

test("core search surfaces explain registration limits and data freshness", async () => {
  const homePage = await readFile(homePageUrl, "utf8");
  const detailPage = await readFile(detailPageUrl, "utf8");
  const nearbyPage = await readFile(nearbyPageUrl, "utf8");
  const dataPage = await readFile(dataPageUrl, "utf8");

  // Each caveat has one place: one line per page, the full text on /om-data.
  assert.match(homePage, /Vi kan ikke se, om rummene er åbne\./);
  // "Ved varsling" lives in one component, shown on the front page and the 410 page.
  assert.match(homePage, /<EmergencyGuidance /);
  const [guidance, retiredPage] = await Promise.all([
    readFile(new URL("../src/components/EmergencyGuidance.tsx", import.meta.url), "utf8"),
    readFile(new URL("../src/app/intern/fjernet/[slug]/page.tsx", import.meta.url), "utf8"),
  ]);
  assert.match(guidance, /Ved varsling:/);
  assert.match(retiredPage, /<EmergencyGuidance /);
  assert.match(nearbyPage, /Adgang og stand er ikke bekræftet\./);
  assert.match(detailPage, /Adgang og stand er ikke bekræftet\./);
  assert.match(detailPage, /Ikke verificeret/);
  assert.match(dataPage, /Hvad siden ikke lover/);
  assert.match(detailPage, /Datakilde/);
  assert.match(detailPage, /Seneste dataimport/);
  assert.match(dataPage, /Hvor kommer data fra\?/);
  assert.match(dataPage, /Seneste dataimport/);
});

test("new searches use tab-local state and a URL without address or coordinates", async () => {
  const addressSearch = await readFile(addressSearchUrl, "utf8");
  const nearbyPage = await readFile(nearbyPageUrl, "utf8");
  const nearbyApi = await readFile(nearbyApiUrl, "utf8");

  assert.match(addressSearch, /saveNearbySearchContext/);
  assert.match(addressSearch, /router\.push\('\/naer-dig'\)/);
  assert.doesNotMatch(addressSearch, /URLSearchParams/);
  assert.doesNotMatch(addressSearch, /router\.push\(`\/naer-dig\?/);
  assert.match(nearbyPage, /method: 'POST'/);
  assert.match(nearbyPage, /\{ lat, lng, limit: nearbyResultLimit \}/);
  assert.match(nearbyPage, /\{ lat, lng, limit: nearbyResultLimit, radius: radiusKm \* 1000 \}/);
  assert.doesNotMatch(nearbyPage, /nearby\/grouped\?/);
  assert.match(nearbyApi, /export async function POST/);
});

test("nearby results use explicit actions and a mobile list-map switch", async () => {
  const nearbyPage = await readFile(nearbyPageUrl, "utf8");
  const rowStart = nearbyPage.indexOf("<li\n                        key={shelter.id}");
  const rowOpeningEnd = nearbyPage.indexOf(">\n", rowStart);
  const resultRowOpening = nearbyPage.slice(rowStart, rowOpeningEnd);

  assert.match(nearbyPage, /role="tablist"/);
  assert.match(nearbyPage, /aria-controls="nearby-list-panel"/);
  assert.match(nearbyPage, /aria-controls="nearby-map-panel"/);
  assert.ok(rowStart > 0, "result rows render as list items");
  // No caveat or disclosure per result: the address links to the detail page.
  assert.doesNotMatch(nearbyPage, /Adgang ikke bekræftet · Stand ikke verificeret/);
  assert.doesNotMatch(nearbyPage, /<details/);
  assert.match(nearbyPage, /<Link href=\{detailPath\}/);
  assert.match(nearbyPage, /Vis på kort/);
  assert.match(nearbyPage, /aria-label="Valgt registrering"/);
  assert.doesNotMatch(resultRowOpening, /tabIndex=/);
  assert.doesNotMatch(resultRowOpening, /onClick=/);
});

test("detail pages expose contact, moderated reporting and related registrations", async () => {
  const detailPage = await readFile(detailPageUrl, "utf8");
  const reportForm = await readFile(reportFormUrl, "utf8");
  const reportApi = await readFile(reportApiUrl, "utf8");

  assert.doesNotMatch(detailPage, /Vis på kort/);
  assert.match(detailPage, /Vis vej i Google Maps/);
  assert.match(detailPage, /kommunen via Borger\.dk/);
  assert.match(detailPage, /Andre registreringer i området/);
  assert.doesNotMatch(detailPage, /Andre registreringer i nærheden/);
  assert.match(detailPage, /ReportShelterIssue/);
  assert.match(detailPage, /getAppV2PublicRelatedShelters/);
  assert.match(reportForm, /moderationskø/);
  assert.match(reportForm, /ændres ikke automatisk/i);
  assert.match(reportApi, /isSameOrigin/);
  assert.match(reportApi, /rateLimit/);
  assert.match(reportApi, /consumeDistributedRateLimit/);
  assert.match(reportApi, /admin\.rpc\("submit_public_shelter_report"/);
  assert.doesNotMatch(reportApi, /\.from\("shelter_reports"\)\.insert/);
});

test("shelter detail routes resolve old URLs and redirect to one canonical identity", async () => {
  const [detailPage, queries, publicUrl] = await Promise.all([
    readFile(detailPageUrl, "utf8"),
    readAppV2Queries(),
    readFile(publicUrlUrl, "utf8"),
  ]);

  assert.match(detailPage, /resolveAppV2PublicShelter/);
  assert.match(detailPage, /resolveReadableShelterSlug/);
  assert.match(detailPage, /getShelterRedirectKind\(resolution\.resolvedAsReadable\) === "temporary"\) redirect\(target as Route\);\s*permanentRedirect\(target\)/);
  assert.match(queries, /from\("shelter_slug_aliases"\)/);
  assert.match(queries, /getStableShelterSlug/);
  assert.match(publicUrl, /registrering-/);
  assert.match(publicUrl, /encodeURIComponent\(slug\)/);
});

test("desktop map focus stays visible and the mobile sheet can close with focus return", async () => {
  const nearbyPage = await readFile(nearbyPageUrl, "utf8");

  assert.match(nearbyPage, /if \(!isDesktopMap\) mapTabRef\.current\?\.focus\(\{ preventScroll: true \}\)/);
  assert.match(nearbyPage, /role=\{isDesktopMap \? undefined : 'tabpanel'\}/);
  assert.match(nearbyPage, /Luk oplysninger/);
  assert.match(nearbyPage, /closeSelectedShelter/);
  assert.match(await readFile(new URL("../src/components/ShelterMap.tsx", import.meta.url), "utf8"), /scrollWheelZoom=\{false\}/);
});

test("production build and Safari-compatible browser stories run before merge", async () => {
  const [config, workflow] = await Promise.all([
    readFile(playwrightConfigUrl, "utf8"),
    readFile(applicationQualityWorkflowUrl, "utf8"),
  ]);

  assert.match(config, /name: "mobile-webkit"/);
  assert.match(config, /devices\["iPhone 15"\]/);
  assert.match(config, /name: "desktop-firefox"/);
  assert.match(config, /name: "desktop-webkit"/);
  assert.match(workflow, /playwright install --with-deps chromium firefox webkit/);
  assert.match(workflow, /supabase@2\.115\.0 test db supabase\/tests --local/);
  assert.doesNotMatch(workflow, /if: github\.event_name != 'pull_request'/);
});

test("expensive public APIs use shared rate limits without globally limiting page requests", async () => {
  const nearbyApi = await readFile(nearbyApiUrl, "utf8");
  const countryMapApi = await readFile(countryMarkerApiUrl, "utf8");
  const metricsApi = await readFile(new URL("../src/app/api/metrics/route.ts", import.meta.url), "utf8");
  const reportApi = await readFile(reportApiUrl, "utf8");
  const clientErrorApi = await readFile(clientErrorApiUrl, "utf8");
  const proxy = await readFile(proxyUrl, "utf8");

  assert.match(nearbyApi, /consumeDistributedRateLimit/);
  assert.match(countryMapApi, /consumeDistributedRateLimit/);
  assert.match(metricsApi, /consumeDistributedRateLimit/);
  assert.match(reportApi, /consumeDistributedRateLimit/);
  assert.match(clientErrorApi, /consumeDistributedRateLimit/);
  assert.doesNotMatch(proxy, /rateLimit\(/);
});

test("private contact and reporting operations fail closed when the shared limiter is unavailable", async () => {
  const protectedRoutes = await Promise.all([
    readFile(reportApiUrl, "utf8"),
    ...privacyContactApiUrls.map((url) => readFile(url, "utf8")),
  ]);

  for (const route of protectedRoutes) {
    assert.match(route, /if \(!sharedLimit\.available\)/);
    assert.match(route, /503/);
  }
});

test("the compact footer links to accurate privacy and reporting guidance", async () => {
  const privacyPage = await readFile(privacyPageUrl, "utf8");
  const footer = await readFile(footerUrl, "utf8");
  const dataPage = await readFile(dataPageUrl, "utf8");

  assert.match(footer, /\/privatliv/);
  assert.match(footer, /\/om-data#rapportering/);
  assert.match(privacyPage, /fanesession/);
  assert.match(privacyPage, /queryparametre og fragmenter/);
  assert.match(privacyPage, /privat moderationskø/);
  assert.match(privacyPage, /kræver netforbindelse/);
  assert.doesNotMatch(privacyPage, /tilbyder ikke en offlinekopi/);
  assert.match(privacyPage, /Viser gemte data/);
  assert.match(privacyPage, /Gem til brug uden net/);
  assert.match(privacyPage, /ikke en del af samtykket/);
  assert.match(privacyPage, /Dataansvarlig og kontakt/);
  assert.match(privacyPage, /Retsgrundlaget/);
  assert.match(privacyPage, /Dine rettigheder/);
  assert.match(privacyPage, /24 måneder/);
  assert.match(privacyPage, /5 år/);
  assert.match(privacyPage, /id="samtykke"/);
  assert.match(privacyPage, /<ConsentSettings \/>/);
  assert.match(privacyPage, /dit samtykke efter artikel 6, stk\. 1,\s+litra a/);
  assert.match(privacyPage, /Senest opdateret 1\. november 2026\./);
  const technicalSection = privacyPage.slice(
    privacyPage.indexOf('id="technical-heading"'),
    privacyPage.indexOf('id="analytics-heading"'),
  );
  const analyticsSection = privacyPage.slice(
    privacyPage.indexOf('id="analytics-heading"'),
    privacyPage.indexOf('id="reports-heading"'),
  );
  assert.match(technicalSection, /kommuneside, står din søgetekst i sidens adresse/);
  assert.match(technicalSection, /&quot;Script error\.&quot; gemmes ikke/);
  assert.match(technicalSection, /ikke oplyser en\s+webadresse for det script/);
  assert.doesNotMatch(technicalSection, /andre websteders kode, gemmes ikke/);
  assert.match(technicalSection, /timevis tæller/);
  assert.match(technicalSection, /afhænger derfor ikke af samtykke/);
  assert.match(technicalSection, /artikel 6, stk\. 1, litra f/);
  assert.match(analyticsSection, /Tælleren for fejlrapporter er ikke omfattet af samtykket/);
  assert.match(footer, /\/privatliv#samtykke/);
  assert.match(dataPage, /id="rapportering"/);
  assert.match(dataPage, /Kildeangivelse:/);
  assert.match(dataPage, /brugsvilkår for BBR/);
  assert.match(dataPage, /brugsvilkår for DAR/);
  assert.match(dataPage, /Hvem står bag\?/);
});

test("search context is short-lived and has a memory-only storage fallback", async () => {
  const source = await readFile(searchContextUrl, "utf8");

  assert.match(source, /60 \* 60 \* 1000/);
  assert.match(source, /volatileNearbySearchContext/);
  assert.match(source, /sessionStorage\.setItem/);
  assert.match(source, /parseNearbySearchContext\(volatileNearbySearchContext\)/);
  assert.doesNotMatch(source, /12 \* 60 \* 60/);
});

test("client errors enforce origin, body and location privacy boundaries", async () => {
  const [route, sanitizer] = await Promise.all([
    readFile(clientErrorApiUrl, "utf8"),
    readFile(errorSanitizerUrl, "utf8"),
  ]);

  assert.match(route, /isSameOrigin/);
  assert.match(route, /maximumBodyBytes/);
  assert.match(route, /readBoundedRequestText\(request, maximumBodyBytes\)/);
  assert.match(route, /parseAndSanitizeClientErrorReport/);
  assert.doesNotMatch(route, /userAgent|userId|ERROR_WEBHOOK/);
  assert.match(sanitizer, /allowedReportKeys/);
  assert.match(sanitizer, /allowedContextKeys/);
  assert.match(sanitizer, /danishCoordinatePairPattern/);
  assert.match(sanitizer, /danishAddressPattern/);
  assert.match(sanitizer, /maximumStackLines/);
});

test("the site is explicitly a browser-based online service rather than an offline PWA", async () => {
  const manifest = JSON.parse(await readFile(manifestUrl, "utf8")) as Record<string, unknown>;
  const layout = await readFile(layoutUrl, "utf8");

  assert.equal(manifest.display, "browser");
  assert.equal("orientation" in manifest, false);
  assert.doesNotMatch(layout, /appleWebApp/);
  assert.doesNotMatch(layout, /twitter:[\s\S]*creator:/);
});

test("production CSP keeps only the free OSM tile host and required public services", async () => {
  const config = await readFile(nextConfigUrl, "utf8");
  const mapProvider = await readFile(mapProviderUrl, "utf8");

  assert.match(config, /osmTileOrigin/);
  assert.match(mapProvider, /https:\/\/tile\.openstreetmap\.org/);
  assert.match(config, /developmentConnections = environment === 'development'/);
  assert.match(config, /script-src-attr 'none'/);
  assert.doesNotMatch(config, /https:\/\/\*\.vercel\.app/);
  assert.doesNotMatch(config, /stadiamaps|maptiler|cartocdn|nominatim|dawa\.aws|raw\.githubusercontent/);
  assert.doesNotMatch(config, /https:\/\/\*\.tile\.openstreetmap\.org/);
});

test("all Leaflet maps use the current non-subdomain OpenStreetMap tile URL", async () => {
  const mapProvider = await readFile(mapProviderUrl, "utf8");
  const mapSourceFiles = [
    // The result page and the detail page share this map.
    await readFile(new URL("../src/components/ShelterMap.tsx", import.meta.url), "utf8"),
    await readFile(countryMapUrl, "utf8"),
    await readFile(municipalityMapUrl, "utf8"),
  ];
  const mapSources = mapSourceFiles.join("\n");

  assert.doesNotMatch(mapSources, /\{s\}\.tile\.openstreetmap\.org/);
  assert.doesNotMatch(mapSources, /https:\/\/tile\.openstreetmap\.org/);
  for (const source of mapSourceFiles) assert.match(source, /<ResilientMapTileLayer/);
  assert.match(mapProvider, /https:\/\/tile\.openstreetmap\.org/);
  assert.match(mapProvider, /OpenStreetMap<\/a> contributors/);
});

test("zero-cost maps defer tile requests and keep a list fallback", async () => {
  const nearbyPage = await readFile(nearbyPageUrl, "utf8");
  const municipalityExperience = await readFile(municipalityExperienceUrl, "utf8");
  const fallback = await readFile(mapFallbackUrl, "utf8");

  assert.match(nearbyPage, /shouldRenderMap/);
  assert.match(nearbyPage, /mobileView === 'map' \|\| isDesktopMap/);
  assert.match(municipalityExperience, /IntersectionObserver/);
  assert.match(municipalityExperience, /mapActivated/);
  assert.match(fallback, /Kortbaggrunden er ikke tilgængelig/);
  assert.match(fallback, /Adresser og registreringer virker stadig/);
});

test("the national map requests bounded server clusters without low-zoom sampling", async () => {
  const countryMap = await readFile(countryMapUrl, "utf8");
  const markerApi = await readFile(countryMarkerApiUrl, "utf8");

  assert.match(countryMap, /MapViewportEvents/);
  assert.match(countryMap, /format: "features"/);
  assert.match(countryMap, /revision: datasetRevision/);
  assert.match(countryMap, /north: String\(viewport\.north\)/);
  assert.match(countryMap, /ServerClusterLayer/);
  assert.match(countryMap, /createBufferedCountryMapViewport/);
  assert.match(markerApi, /getAppV2PublicCountryMarkersForRevision/);
  assert.match(markerApi, /buildCountryMapFeatures/);
  assert.match(markerApi, /getAppV2PublicDataRevision/);
  assert.match(markerApi, /quantizeCountryMapViewport/);
  assert.match(markerApi, /COUNTRY_MAP_REVISION_CHANGED/);
  assert.match(markerApi, /INVALID_COUNTRY_MAP_REQUEST/);
  assert.doesNotMatch(markerApi, /getAppV2PublicCountryShelterMarkers/);
});

test("municipality pages use bounded summaries and allow ISR", async () => {
  const [overview, dataPage, queries] = await Promise.all([
    readFile(municipalityOverviewUrl, "utf8"),
    readFile(dataPageUrl, "utf8"),
    readAppV2Queries(),
  ]);

  assert.match(overview, /getAppV2MunicipalitySummaries/);
  assert.match(overview, /export const revalidate = 3600/);
  assert.doesNotMatch(overview, /force-dynamic/);
  assert.match(dataPage, /getAppV2PublicMunicipalitySummaryCount/);
  assert.match(queries, /municipality_summary_public_v1/);
  assert.doesNotMatch(queries, /getPublicShelterAggregatesByMunicipalityId/);
  assert.doesNotMatch(queries, /municipalityStatsPageSize/);
});

test("nearby accepts only bounded POST bodies", async () => {
  const nearbyApi = await readFile(nearbyApiUrl, "utf8");

  assert.match(nearbyApi, /maximumBodyBytes = 2_048/);
  assert.match(nearbyApi, /readBoundedRequestText\(request, maximumBodyBytes\)/);
  assert.ok(nearbyApi.indexOf("rateLimit(request") < nearbyApi.indexOf("readBoundedRequestText(request"));
  assert.match(nearbyApi, /status: 405/);
  assert.match(nearbyApi, /response\.headers\.set\("Allow", "POST"\)/);
  assert.doesNotMatch(nearbyApi, /handleNearbyRequest\(request, request\.nextUrl\.searchParams/);
});

test("the national map page loads aggregate stats instead of all markers", async () => {
  const mapPage = await readFile(countryMapPageUrl, "utf8");

  assert.match(mapPage, /getAppV2PublicDataStats/);
  assert.doesNotMatch(mapPage, /getAppV2PublicCountryShelterMarkers/);
  assert.doesNotMatch(mapPage, /markers\.reduce/);
});

test("the health endpoint exposes bounded CDN readiness and separate cheap liveness", async () => {
  const [healthApi, livenessApi] = await Promise.all([
    readFile(healthApiUrl, "utf8"),
    readFile(livenessApiUrl, "utf8"),
  ]);

  assert.match(healthApi, /getAppV2PublicDataStats/);
  assert.match(healthApi, /getAppV2CurrentDatasetPublication/);
  assert.match(healthApi, /VERCEL_GIT_COMMIT_SHA/);
  assert.match(healthApi, /VERCEL_DEPLOYMENT_ID/);
  assert.match(healthApi, /SITE_BUILD_TIMESTAMP/);
  assert.match(healthApi, /public_data_is_stale/);
  assert.match(healthApi, /publication_import_link_is_inconsistent/);
  assert.match(healthApi, /getOperationalHealth/);
  assert.match(healthApi, /trusted_operational_heartbeat_is_stale/);
  assert.doesNotMatch(healthApi, /SUPABASE_SECRET_KEY/);
  assert.doesNotMatch(healthApi, /unstable_cache/);
  assert.match(healthApi, /must-revalidate/);
  assert.match(healthApi, /s-maxage=/);
  assert.match(livenessApi, /status: "ok"/);
  assert.doesNotMatch(livenessApi, /getAppV2|Supabase|database/);
});

test("the private moderator flow requires GitHub, an allowlisted identity and MFA", async () => {
  const adminPage = await readFile(adminPageUrl, "utf8");
  const adminActions = await readFile(adminActionsUrl, "utf8");
  const adminAuth = await readFile(adminAuthUrl, "utf8");
  const adminMfa = await readFile(adminMfaUrl, "utf8");
  const authCallback = await readFile(authCallbackUrl, "utf8");

  assert.match(authCallback, /exchangeCodeForSession/);
  assert.match(authCallback, /identity\.provider === "github"/);
  assert.match(authCallback, /link_moderator_identity_v1/);
  assert.match(adminAuth, /get_current_moderator_profile_v1/);
  assert.match(adminAuth, /assuranceLevel !== "aal2"/);
  assert.match(adminMfa, /challengeAndVerify/);
  assert.match(adminMfa, /factorType: "totp"/);
  assert.match(adminPage, /list_shelter_reports_for_moderation_v1|Moderationskø/);
  assert.match(adminActions, /requireModerator\(true\)/);
  assert.match(adminActions, /moderate_shelter_report_v1/);
  assert.doesNotMatch(adminPage, /SUPABASE_SECRET_KEY/);
});

test("private data operations reauthorize rollback and require owner confirmation", async () => {
  const operationsPage = await readFile(adminOperationsPageUrl, "utf8");
  const operationsActions = await readFile(adminOperationsActionsUrl, "utf8");

  assert.match(operationsPage, /getImportOperations/);
  assert.match(operationsPage, /profile\.role === "owner"/);
  assert.match(operationsPage, /Skriv GENDAN/);
  assert.match(operationsActions, /requireModerator\(true\)/);
  assert.match(operationsActions, /profile\.role !== "owner"/);
  assert.match(operationsActions, /confirmation !== "GENDAN"/);
  assert.match(operationsActions, /rollback_dataset_publication_as_owner_v1/);
  assert.match(operationsActions, /p_actor_account_id: profile\.moderatorId/);
  assert.doesNotMatch(operationsPage, /SUPABASE_SECRET_KEY/);
});

test("privacy copy documents mail-free contact and bounded retention", async () => {
  const privacyPage = await readFile(privacyPageUrl, "utf8");

  assert.match(privacyPage, /Der indsamles ikke navn eller e-mailadresse/);
  assert.match(privacyPage, /sagsnummer og en tilfældig adgangskode/);
  assert.match(privacyPage, /SHA-256-kontrolværdi/);
  assert.match(privacyPage, /højst 12 måneder efter lukningen/);
  assert.match(privacyPage, /fritekstnote redigeres senest 24 måneder/);
  assert.match(privacyPage, /auditspor slettes efter 5 år/);
  assert.doesNotMatch(privacyPage, /mailto:/);
});

test("the footer is a landmark of its own, outside every page's main", async () => {
  const layout = await readFile(layoutUrl, "utf8");
  assert.match(layout, /\{children\}\s*\n\s*\{\/\*[^*]*\*\/\}\s*\n\s*<GlobalFooter \/>/);
  for (const url of [homePageUrl, detailPageUrl, nearbyPageUrl, privacyPageUrl, dataPageUrl, countryMapPageUrl]) {
    assert.doesNotMatch(await readFile(url, "utf8"), /<GlobalFooter/);
  }
});

test("titles, headings and map help use the agreed wording", async () => {
  const [home, kort, municipalityView, municipalityMetadata, notFound, detailMap] = await Promise.all([
    readFile(homePageUrl, "utf8"),
    readFile(countryMapPageUrl, "utf8"),
    readFile(new URL("../src/app/kommune/[slug]/kommune-view.tsx", import.meta.url), "utf8"),
    readFile(new URL("../src/app/kommune/[slug]/metadata.ts", import.meta.url), "utf8"),
    readFile(new URL("../src/app/not-found.tsx", import.meta.url), "utf8"),
    readFile(new URL("../src/components/ShelterDetailMap.tsx", import.meta.url), "utf8"),
  ]);
  assert.match(home, /title: 'Find beskyttelsesrum nær dig \| Find Beskyttelsesrum'/);
  assert.match(home, /absoluteTitle: true/);
  assert.match(kort, /Kortet kan flyttes med tastaturet, men adresserne kan kun åbnes fra/);
  assert.match(kort, /href="\/kommune"/);
  assert.match(municipalityView, />Beskyttelsesrum i \{municipality\.name\}</);
  assert.match(municipalityMetadata, /`Beskyttelsesrum i \$\{kommuneName\}/);
  assert.match(notFound, /<AddressSearch \/>/);
  // One action shows the map: the placeholder is the "Vis kort" button (5.2).
  assert.doesNotMatch(detailMap, /Vis kortet/);
  assert.match(detailMap, /className="flex h-40 w-full/);
  assert.match(detailMap, /\n\s+Vis kort\n/);
});

test("an offline copy keeps the map chunks a phone has not opened yet", async () => {
  const [control, wrapper, client, map] = await Promise.all([
    readFile(new URL("../src/components/OfflineCopyControl.tsx", import.meta.url), "utf8"),
    readFile(new URL("../src/app/naer-dig/map-wrapper.tsx", import.meta.url), "utf8"),
    readFile(new URL("../src/app/naer-dig/client.tsx", import.meta.url), "utf8"),
    readFile(new URL("../src/components/ShelterMap.tsx", import.meta.url), "utf8"),
  ]);
  // Preloads must reuse the loaders behind dynamic(), since chunks are named per import site.
  assert.match(control, /const chunksLoaded = await loadNearbyChunks\(\);\s+const \{ failed \} = await saveOfflineCopy/);
  // A chunk that could not be fetched gives the partial-copy message, not "virker nu også uden net".
  assert.match(control, /\.then\(\(\) => true, \(\) => false\)/);
  assert.match(control, /failed > 0 \|\| !chunksLoaded \?/);
  assert.match(wrapper, /dynamic\(\s*loadNearbyClient,/);
  assert.match(client, /dynamic\(loadShelterMap,/);
  assert.match(map, /dynamic\(loadTileLayer,/);
  assert.match(map, /loadReactLeaflet\(\)\.then\(\(mod\) => mod\.MapContainer\)/);
});

test("the 410 page uses the site layout and keeps status 410 (5.1)", async () => {
  const route = await readFile(new URL("../src/app/beskyttelsesrum/[slug]/fjernet/route.ts", import.meta.url), "utf8");
  assert.match(route, /\/intern\/fjernet\/\$\{encodeURIComponent\(slug\)\}/);
  assert.match(route, /renderWithSiteLayout\(request, slug\) \?\? retiredShelterHtml\(shelter\)/);
  assert.match(route, /status: 410/);
  const robots = await readFile(new URL("../src/app/robots.ts", import.meta.url), "utf8");
  assert.match(robots, /'\/intern\/'/);
});
