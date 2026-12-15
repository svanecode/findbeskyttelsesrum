import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test from "node:test";

import { loadServerModule } from "./support/load-server-module";

const require = createRequire(import.meta.url);
const nextServer = require("next/server") as typeof import("next/server");

type Marker = { slug: string; latitude: number; longitude: number };
type CountryMapModule = typeof import("../src/lib/supabase/queries/country-map");
type PageResult = { data: unknown[] | null; error: { message: string } | null };
type PageRead = (page: number, signal?: AbortSignal) => Promise<PageResult>;

const pageSize = 3;

function row(index: number, overrides: Record<string, unknown> = {}) {
  return {
    id: `id-${index}`,
    slug: `registrering-${index}`,
    name: `Registrering ${index}`,
    address_line1: `Testvej ${index}`,
    postal_code: "8000",
    city: "Aarhus C",
    latitude: 55 + index / 100,
    longitude: 10,
    capacity: 50,
    source_application_code: "120",
    ...overrides,
  };
}

/** The rows of one page out of `total` rows. */
function pageOf(total: number, page: number) {
  const rows = [];
  for (let index = page * pageSize; index < Math.min(total, (page + 1) * pageSize); index += 1) rows.push(row(index));
  return rows;
}

/** A Supabase client that answers the page reads of country_marker_public_v2 and records them. */
function fakeClient(read: PageRead) {
  const ranges: Array<[number, number]> = [];
  const createClient = () => {
    let page = 0;
    let signal: AbortSignal | undefined;
    const query = {
      from: () => query,
      select: () => query,
      order: () => query,
      range: (from: number, to: number) => {
        ranges.push([from, to]);
        page = from / pageSize;
        return query;
      },
      abortSignal: (value: AbortSignal) => {
        signal = value;
        return query;
      },
      then: (resolve: (value: PageResult) => unknown, reject: (reason: unknown) => unknown) =>
        read(page, signal).then(resolve, reject),
    };
    return query;
  };
  return { createClient, ranges };
}

/** A data cache keyed like readForRevision that never stores a failed read. */
function fakeRevisionCache() {
  const entries = new Map<string, unknown>();
  const readForRevision = async (name: string, revision: string, key: string, read: () => Promise<unknown>) => {
    const cacheKey = JSON.stringify([name, revision, key]);
    if (entries.has(cacheKey)) return entries.get(cacheKey);
    const result = await read();
    entries.set(cacheKey, result);
    return result;
  };
  return { readForRevision, entries };
}

async function createStore(read: PageRead, options: { pageTimeoutMs?: number } = {}) {
  const countryMap = await loadServerModule<CountryMapModule>(
    new URL("../src/lib/supabase/queries/country-map.ts", import.meta.url),
    {
      "@/lib/app-v2-public": { createAppV2PublicClient: () => { throw new Error("unused in this test"); } },
      "@/lib/nearby/tiles": await import("../src/lib/nearby/tiles"),
      "./public-data-cache": { readForRevision: () => { throw new Error("unused in this test"); } },
      "./shared": { sitemapShelterPageSize: pageSize },
    },
  );
  const client = fakeClient(read);
  const cache = fakeRevisionCache();
  const store = countryMap.createCountryMarkerStore({
    createClient: client.createClient as never,
    readForRevision: cache.readForRevision as never,
    ...options,
  });
  return { store, client, cache };
}

test("the list is read two pages at a time and ends at the first short page", async () => {
  const { store, client, cache } = await createStore(async (page) => ({ data: pageOf(7, page), error: null }));
  const markers = await store.forRevision("publication:1");

  assert.deepEqual(markers.map((marker) => marker.slug), [0, 1, 2, 3, 4, 5, 6].map((index) => `registrering-${index}`));
  // Pages 0 and 1 are full, page 2 holds the last row; page 3 is read with it and is empty.
  assert.deepEqual(client.ranges.sort((a, b) => a[0] - b[0]), [[0, 2], [3, 5], [6, 8], [9, 11]]);
  assert.deepEqual(
    Array.from(cache.entries.keys()).sort(),
    [0, 1, 2, 3].map((page) => JSON.stringify(["country-marker-page", "publication:1", String(page)])),
  );
});

test("a full last page is followed by one more read, and rows without coordinates still count toward the page", async () => {
  const { store, client } = await createStore(async (page) => ({
    data: page === 0 ? [row(0), row(1, { latitude: null }), row(2)] : pageOf(6, page),
    error: null,
  }));
  const markers = await store.forRevision("publication:1");

  // A page with a dropped row is not mistaken for the last page.
  assert.deepEqual(markers.map((marker) => marker.slug), ["registrering-0", "registrering-2", "registrering-3", "registrering-4", "registrering-5"]);
  assert.equal(client.ranges.length, 4, "six rows fill two pages, so the empty third page ends the list");
});

test("a failed page read is tried once more before the list fails", async () => {
  let failures = 0;
  const { store, client } = await createStore(async (page) => {
    if (page === 1 && failures === 0) {
      failures += 1;
      return { data: null, error: { message: "canceling statement due to statement timeout" } };
    }
    return { data: pageOf(4, page), error: null };
  });

  assert.equal((await store.forRevision("publication:1")).length, 4);
  assert.equal(client.ranges.filter(([from]) => from === 3).length, 2);
  assert.equal(client.ranges.length, 3);
});

test("two revisions stay in memory, so alternating between them reads the database once each", async () => {
  const { store, client } = await createStore(async (page) => ({ data: pageOf(2, page), error: null }));

  const first = store.forRevision("publication:1");
  assert.equal(store.forRevision("publication:1"), first, "concurrent requests share one load");
  const second = store.forRevision("publication:2");
  assert.equal(store.forRevision("publication:1"), first, "the new revision's load did not replace the old list");
  assert.equal(store.forRevision("publication:2"), second, "nor did the old revision replace the pending new load");
  assert.deepEqual(store.loadedRevisions(), [], "nothing is offered before it has loaded");
  await Promise.all([first, second]);
  for (let round = 0; round < 3; round += 1) {
    await store.forRevision("publication:1");
    await store.forRevision("publication:2");
  }
  assert.equal(client.ranges.length, 4, "two pages per revision, read once");
  assert.deepEqual(store.loadedRevisions(), ["publication:2", "publication:1"]);

  // A third revision replaces the one used longest ago, so memory stays at two lists.
  await store.forRevision("publication:1");
  await store.forRevision("publication:3");
  assert.deepEqual(store.loadedRevisions(), ["publication:3", "publication:1"]);
});

test("a failed load leaves memory, and the list of the other revision stays", async () => {
  let down = false;
  const { store, cache } = await createStore(async (page) => down
    ? { data: null, error: { message: "connection refused" } }
    : { data: pageOf(2, page), error: null });

  await store.forRevision("publication:1");
  down = true;
  await assert.rejects(store.forRevision("publication:2"), /Could not load app_v2 country shelter markers/);
  assert.deepEqual(store.loadedRevisions(), ["publication:1"]);
  assert.equal(Array.from(cache.entries.keys()).some((key) => key.includes("publication:2")), false, "a failed page is not cached");

  down = false;
  assert.equal((await store.forRevision("publication:2")).length, 2, "the next request starts a new load");
  assert.deepEqual(store.loadedRevisions(), ["publication:2", "publication:1"]);
});

test("a page read that never answers is aborted, not retried, and does not stay in memory", async () => {
  const signals: AbortSignal[] = [];
  let hang = true;
  const { store, client } = await createStore((page, signal) => {
    if (!hang) return Promise.resolve({ data: pageOf(1, page), error: null });
    if (signal) signals.push(signal);
    return new Promise<PageResult>(() => undefined);
  }, { pageTimeoutMs: 20 });

  await assert.rejects(store.forRevision("publication:1"), { name: "CountryMarkerPageTimeoutError" });
  assert.equal(client.ranges.length, 2, "one attempt per page of the first round");
  assert.equal(signals.length, 2);
  // The list fails on the first page's timeout; the second page's own timer follows it.
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.ok(signals.every((signal) => signal.aborted), "the hung requests are cancelled");
  assert.deepEqual(store.loadedRevisions(), []);

  hang = false;
  assert.equal((await store.forRevision("publication:1")).length, 1, "the next request is not stuck on the hung load");
});

test("a tile includes registrations exactly on its bounds and only the labels they use", async () => {
  const bounds = { south: 55.6, north: 55.65, west: 12.5, east: 12.6 };
  const marker = (slug: string, latitude: number, longitude: number, code: string | null = "120") =>
    ({ slug, latitude, longitude, sourceApplicationCode: code });
  const nearby = await loadServerModule<typeof import("../src/lib/supabase/queries/nearby")>(
    new URL("../src/lib/supabase/queries/nearby.ts", import.meta.url),
    {
      "@/lib/app-v2-public": { createAppV2PublicClient: () => { throw new Error("unused in this test"); } },
      "@/lib/public-labels": { normalizePublicApplicationLabel: (label: string) => label },
      "./country-map": {
        getAppV2PublicCountryMarkersForRevision: async () => [
          marker("south-west-corner", 55.6, 12.5),
          marker("north-east-corner", 55.65, 12.6, "320"),
          marker("inside", 55.62, 12.55, null),
          marker("just-south", 55.5999, 12.55, "999"),
          marker("just-north", 55.6501, 12.55, "999"),
          marker("just-west", 55.62, 12.4999, "999"),
          marker("just-east", 55.62, 12.6001, "999"),
        ],
      },
      "./public-data-cache": {
        readForRevision: async () => ({ "120": "Kontor", "320": "Skole", "999": "Uden for flisen" }),
        readPublicDataRevisionKey: async () => "publication:1",
      },
      "./shared": {},
    },
  );

  const tile = await nearby.getAppV2PublicNearbyTile("publication:1", bounds);
  assert.deepEqual(tile.markers.map((item: Marker) => item.slug), ["south-west-corner", "north-east-corner", "inside"]);
  assert.deepEqual(tile.labels, { "120": "Kontor", "320": "Skole" });
});

test("related registrations fall back to postcode and municipality when the tiles cannot be read", async (t) => {
  const logged = t.mock.method(console, "error", () => undefined);
  const unused = () => { throw new Error("unused in this test"); };
  const fallbackRow = { id: "fb-1", slug: "registrering-fb1", address_line1: "Fallbackvej 1", postal_code: "1550", city: "København V", capacity: 80 };
  const query = {
    select: () => query,
    eq: () => query,
    neq: () => query,
    order: () => query,
    limit: () => Promise.resolve({ data: [fallbackRow], error: null }),
  };
  const shelters = await loadServerModule<typeof import("../src/lib/supabase/queries/shelters")>(
    new URL("../src/lib/supabase/queries/shelters.ts", import.meta.url),
    {
      "@/lib/app-v2-public": { createAppV2PublicClient: () => ({ from: () => query }) },
      "@/lib/supabase/app-v2": { createAppV2AdminClient: unused },
      "@/lib/supabase/env": { SupabaseConfigurationError: class extends Error {} },
      "@/lib/supabase/public-rpc-errors": { isMissingPublicRpcError: () => false },
      "@/lib/nearby/related": await import("../src/lib/nearby/related"),
      "@/lib/supabase/read-all-pages": { postgrestMaxRows: 1000, readAllPages: unused },
      react: { cache: <T>(fn: T) => fn },
      "@/lib/shelter-public-url": await import("../src/lib/shelter-public-url"),
      "./municipalities": { getAppV2MunicipalitySummaries: unused },
      "./nearby": { getCachedAppV2PublicNearbyTile: async () => { throw new Error("Could not load app_v2 country shelter markers"); } },
      "./plain-path-owner-rows": { parsePlainPathOwnerRows: () => [] },
      "./public-data-cache": { cachedPerRevision: <T>(_name: string, read: T) => read },
      "./shared": { normalizeMunicipality: unused, normalizePublicShelter: unused, normalizeShelter: unused, sitemapShelterPageSize: 1000 },
    },
  );

  const related = await shelters.getAppV2PublicRelatedShelters({
    shelterId: "id-self", slug: "registrering-self", municipalityId: "m", postalCode: "1550", latitude: 55.6761, longitude: 12.5683,
  });
  assert.deepEqual(related.map((item) => item.slug), ["registrering-fb1"]);
  assert.equal(logged.mock.callCount(), 1);
});

type TileRoute = {
  GET: (request: unknown, context: { params: Promise<{ tile: string; revision?: string[] }> }) => Promise<Response>;
};

async function loadTileRoute(inMemory: string[], readRevision: () => Promise<{ cacheKey: string }>) {
  const tileReads: string[] = [];
  const route = await loadServerModule<TileRoute>(
    new URL("../src/app/api/app-v2/nearby/tiles/[tile]/[[...revision]]/route.ts", import.meta.url),
    {
      "next/server": nextServer,
      "@/lib/rate-limit": { rateLimit: () => true },
      "@/lib/nearby/tiles": await import("../src/lib/nearby/tiles"),
      "@/lib/supabase/queries/country-map": { getAppV2CountryMarkerRevisionsInMemory: () => inMemory },
      "@/lib/supabase/app-v2-queries": {
        getAppV2PublicDataRevision: readRevision,
        getAppV2PublicNearbyTile: async (revision: string) => {
          tileReads.push(revision);
          return { markers: [], labels: {} };
        },
      },
    },
  );
  const get = (revision?: string[]) => route.GET(
    new nextServer.NextRequest(`https://findbeskyttelsesrum.dk/api/app-v2/nearby/tiles/222_31${revision ? `/${revision[0]}` : ""}`),
    { params: Promise.resolve({ tile: "222_31", revision }) },
  );
  return { get, tileReads };
}

const databaseDown = async () => { throw new Error("simulated database outage"); };

test("with the database down a tile is answered from the newest list in memory, briefly shared", async (t) => {
  t.mock.method(console, "error", () => undefined);
  const { get, tileReads } = await loadTileRoute(["publication:7", "publication:6"], databaseDown);

  const unpinned = await get();
  assert.equal(unpinned.status, 200);
  assert.equal(unpinned.headers.get("Cache-Control"), "public, max-age=30, s-maxage=60");
  assert.equal((await unpinned.json()).revision, "publication:7");

  const pinned = await get(["6"]);
  assert.equal(pinned.status, 200);
  assert.equal(pinned.headers.get("Cache-Control"), "public, max-age=30, s-maxage=60");
  assert.equal((await pinned.json()).revision, "publication:6");

  const unknownPin = await get(["5"]);
  assert.equal(unknownPin.status, 502, "a revision that is not in memory cannot be answered or refused");
  assert.equal(unknownPin.headers.get("Cache-Control"), "private, no-store");
  assert.deepEqual(tileReads, ["publication:7", "publication:6"]);
});

test("with the database down and nothing in memory a tile still fails uncached", async (t) => {
  t.mock.method(console, "error", () => undefined);
  const { get, tileReads } = await loadTileRoute([], databaseDown);
  const response = await get();
  assert.equal(response.status, 502);
  assert.equal(response.headers.get("Cache-Control"), "private, no-store");
  assert.deepEqual(tileReads, []);
});

test("a list in memory never replaces the 409 answer while the revision can be read", async () => {
  const { get, tileReads } = await loadTileRoute(["publication:6"], async () => ({ cacheKey: "publication:7" }));
  const response = await get(["6"]);
  assert.equal(response.status, 409);
  assert.equal((await response.json()).currentRevision, 7);
  assert.deepEqual(tileReads, []);
});

async function loadMapRoute(inMemory: string[], readRevision: () => Promise<{ cacheKey: string }>) {
  const listReads: string[] = [];
  const route = await loadServerModule<{ GET: (request: unknown) => Promise<Response> }>(
    new URL("../src/app/api/country-shelters/route.ts", import.meta.url),
    {
      "next/server": nextServer,
      "@/lib/distributed-rate-limit": { consumeDistributedRateLimit: async () => ({ allowed: true, retryAfterSeconds: 0 }) },
      "@/lib/maps/country-map-features": await import("../src/lib/maps/country-map-features"),
      "@/lib/maps/country-map-viewport": await import("../src/lib/maps/country-map-viewport"),
      "@/lib/rate-limit": { rateLimit: () => true },
      "@/lib/supabase/queries/country-map": { getAppV2CountryMarkerRevisionsInMemory: () => inMemory },
      "@/lib/supabase/app-v2-queries": {
        getAppV2PublicDataRevision: readRevision,
        getAppV2PublicCountryMarkersForRevision: async (revision: string) => {
          listReads.push(revision);
          return [{
            slug: "registrering-a", name: "A", addressLine1: "Testvej 1", postalCode: "8000", city: "Aarhus C",
            capacity: 50, sourceApplicationCode: "120", latitude: 56.15, longitude: 10.2,
          }];
        },
      },
    },
  );
  const get = (revision: string) => route.GET(new nextServer.NextRequest(
    `https://findbeskyttelsesrum.dk/api/country-shelters?format=features&revision=${revision}&north=56.3&south=56&east=10.4&west=10&zoom=14`,
  ));
  return { get, listReads };
}

test("with the database down the map is answered from memory for the revision the visitor holds", async (t) => {
  t.mock.method(console, "error", () => undefined);
  const { get, listReads } = await loadMapRoute(["publication:7", "publication:6"], databaseDown);

  const held = await get("publication:6");
  assert.equal(held.status, 200);
  assert.equal(held.headers.get("Cache-Control"), "public, max-age=30, s-maxage=60");
  const body = await held.json();
  assert.equal(body.datasetRevision, "publication:6");
  assert.equal(body.availableCount, 1);

  const other = await get("publication:5");
  assert.equal(other.status, 502);
  assert.equal(other.headers.get("Cache-Control"), "private, no-store");
  assert.deepEqual(listReads, ["publication:6"]);
});

test("the map still answers 409 for an older revision while the revision can be read", async () => {
  const { get, listReads } = await loadMapRoute(["publication:6"], async () => ({ cacheKey: "publication:7" }));
  const response = await get("publication:6");
  assert.equal(response.status, 409);
  assert.equal(response.headers.get("Cache-Control"), "private, no-store");
  assert.equal((await response.json()).currentRevision, "publication:7");
  assert.deepEqual(listReads, []);
});

async function loadRetiredPathsRoute(read: () => Promise<string[]>) {
  const cacheKeys: string[][] = [];
  const route = await loadServerModule<{ GET: (request: unknown) => Promise<Response> }>(
    new URL("../src/app/api/app-v2/retired-paths/route.ts", import.meta.url),
    {
      "next/server": nextServer,
      "@/lib/retired-shelter-paths": {
        readRetiredShelterPathHashes: read,
        retiredShelterPathsContract: "retired-shelter-paths-v1",
      },
      "@/lib/supabase/env": { getSupabasePublicEnv: () => ({ url: "https://example.supabase.co", publishableKey: "key" }) },
      "@/lib/supabase/queries/public-data-cache": {
        readPerRevision: (name: string, key: string, readList: () => Promise<unknown>) => {
          cacheKeys.push([name, key]);
          return readList();
        },
      },
    },
  );
  const get = (search = "") => route.GET(
    new nextServer.NextRequest(`https://findbeskyttelsesrum.dk/api/app-v2/retired-paths${search}`),
  );
  return { get, cacheKeys };
}

test("the removed-path list is read per revision and shared by the CDN; failures and query strings are not", async (t) => {
  t.mock.method(console, "error", () => undefined);
  let reads = 0;
  const working = await loadRetiredPathsRoute(async () => { reads += 1; return ["aa", "bb"]; });

  const response = await working.get();
  assert.equal(response.status, 200);
  assert.match(response.headers.get("Cache-Control") ?? "", /^public, max-age=0, s-maxage=300, stale-while-revalidate=\d+$/);
  assert.deepEqual(await response.json(), { contract: "retired-shelter-paths-v1", hashes: ["aa", "bb"] });
  assert.deepEqual(working.cacheKeys, [["retired-shelter-path-hashes", "all"]]);

  const withQuery = await working.get("?nonce=1");
  assert.equal(withQuery.status, 400);
  assert.equal(withQuery.headers.get("Cache-Control"), "private, no-store");
  assert.equal(reads, 1, "a query string never reaches the database");

  const failing = await loadRetiredPathsRoute(async () => { throw new Error("status 500"); });
  const failed = await failing.get();
  assert.equal(failed.status, 502);
  assert.equal(failed.headers.get("Cache-Control"), "private, no-store");
});

test("the database read of removed paths is paged and throws instead of returning a cut list", async (t) => {
  const { readRetiredShelterPathHashes } = await import("../src/lib/retired-shelter-paths");
  const env = { url: "https://example.supabase.co/", publishableKey: "key" };
  const urls: string[] = [];
  const pages = [
    Array.from({ length: 1000 }, (_, index) => ({ path_hash: `hash-${index}` })),
    [{ path_hash: "hash-last" }, { path_hash: 7 }],
  ];
  t.mock.method(globalThis, "fetch", async (url: string) => {
    urls.push(url);
    return Response.json(pages[urls.length - 1]);
  });
  const hashes = await readRetiredShelterPathHashes(env);
  assert.equal(hashes.length, 1001);
  assert.equal(hashes.at(-1), "hash-last");
  assert.deepEqual(urls.map((url) => new URL(url).searchParams.get("offset")), ["0", "1000"]);
  assert.ok(urls.every((url) => url.startsWith("https://example.supabase.co/rest/v1/rpc/retired_shelter_path_hashes_v1?")));

  t.mock.method(globalThis, "fetch", async () => new Response("statement timeout", { status: 500 }));
  await assert.rejects(readRetiredShelterPathHashes(env), /status 500/);
});

test("the proxy reads removed paths from the site's own route, never the database, and fails open", async (t) => {
  const { isRetiredShelterPath, sha256Hex } = await import("../src/lib/retired-shelter-paths");
  // The list is only fetched from a trusted origin, in production the site's own domain.
  process.env.VERCEL_ENV = "production";
  const origin = "https://findbeskyttelsesrum.dk";
  const removed = await sha256Hex("nyvej-3-8000-aarhus-c");
  const urls: string[] = [];
  let answer: () => Response = () => new Response("<html>Log in</html>", { status: 200, headers: { "Content-Type": "text/html" } });
  t.mock.method(globalThis, "fetch", async (url: string) => {
    urls.push(url);
    return answer();
  });
  const realNow = Date.now;
  let clock = realNow();
  t.mock.method(Date, "now", () => clock);

  // Anything but the list (a protected preview's login page, an error) leaves the page working.
  assert.equal(await isRetiredShelterPath("nyvej-3-8000-aarhus-c", origin), false);
  assert.deepEqual(urls, ["https://findbeskyttelsesrum.dk/api/app-v2/retired-paths"]);
  assert.equal(await isRetiredShelterPath("nyvej-3-8000-aarhus-c", origin), false);
  assert.equal(urls.length, 1, "a failed load is not repeated on every page view");

  // A minute later the list is asked for again, in the background.
  answer = () => Response.json({ contract: "retired-shelter-paths-v1", hashes: [removed] });
  clock += 61_000;
  assert.equal(await isRetiredShelterPath("nyvej-3-8000-aarhus-c", origin), false);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(urls.length, 2);
  assert.equal(await isRetiredShelterPath("nyvej-3-8000-aarhus-c", origin), true);
  assert.equal(await isRetiredShelterPath("ryesgade-18-8000-aarhus-c", origin), false);

  // A later failure keeps the list the instance already has.
  answer = () => new Response("bad gateway", { status: 502 });
  clock += 11 * 60_000;
  assert.equal(await isRetiredShelterPath("nyvej-3-8000-aarhus-c", origin), true);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(urls.length, 3);
  assert.equal(await isRetiredShelterPath("nyvej-3-8000-aarhus-c", origin), true);
  assert.equal(urls.length, 3);
});

test("the removed-path list is only fetched from an origin the caller cannot choose", async () => {
  const { trustedRetiredPathsOrigin } = await import("../src/lib/retired-shelter-paths");
  const site = "https://findbeskyttelsesrum.dk";

  // Production ignores the request's host altogether.
  assert.equal(trustedRetiredPathsOrigin("https://evil.example", { VERCEL: "1", VERCEL_ENV: "production" }), site);
  assert.equal(trustedRetiredPathsOrigin(site, { VERCEL: "1", VERCEL_ENV: "production" }), site);

  // A preview only asks its own deployment or branch address, over https.
  const preview = { VERCEL: "1", VERCEL_ENV: "preview", VERCEL_URL: "app-abc123.vercel.app", VERCEL_BRANCH_URL: "app-git-x.vercel.app" };
  assert.equal(trustedRetiredPathsOrigin("https://app-abc123.vercel.app", preview), "https://app-abc123.vercel.app");
  assert.equal(trustedRetiredPathsOrigin("https://app-git-x.vercel.app", preview), "https://app-git-x.vercel.app");
  assert.equal(trustedRetiredPathsOrigin("http://app-abc123.vercel.app", preview), null);
  assert.equal(trustedRetiredPathsOrigin("https://evil.example", preview), null);
  assert.equal(trustedRetiredPathsOrigin("http://localhost:3000", preview), null);

  // Outside Vercel only a local server is trusted.
  assert.equal(trustedRetiredPathsOrigin("http://localhost:3000", {}), "http://localhost:3000");
  assert.equal(trustedRetiredPathsOrigin("http://127.0.0.1:3000", {}), "http://127.0.0.1:3000");
  assert.equal(trustedRetiredPathsOrigin("https://evil.example", {}), null);
  assert.equal(trustedRetiredPathsOrigin("not a url", {}), null);
});

test("an untrusted origin never fetches a list and the page stays live", async (t) => {
  const { isRetiredShelterPath } = await import("../src/lib/retired-shelter-paths");
  const previous = process.env.VERCEL_ENV;
  delete process.env.VERCEL_ENV;
  let fetched = 0;
  t.mock.method(globalThis, "fetch", async () => {
    fetched += 1;
    return Response.json({ contract: "retired-shelter-paths-v1", hashes: [] });
  });
  try {
    assert.equal(await isRetiredShelterPath("nyvej-3-8000-aarhus-c", "https://evil.example"), false);
    assert.equal(fetched, 0);
  } finally {
    if (previous === undefined) delete process.env.VERCEL_ENV;
    else process.env.VERCEL_ENV = previous;
  }
});
