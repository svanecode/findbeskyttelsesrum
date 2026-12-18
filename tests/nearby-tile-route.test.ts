import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test from "node:test";

import { loadServerModule } from "./support/load-server-module";

const require = createRequire(import.meta.url);
const nextServer = require("next/server") as typeof import("next/server");

type TileRoute = {
  GET: (request: unknown, context: { params: Promise<{ tile: string; revision?: string[] }> }) => Promise<Response>;
};

async function loadRoute(revisions: string[], counters = { tileReads: 0 }) {
  let revisionReads = 0;
  return loadServerModule<TileRoute>(new URL("../src/app/api/app-v2/nearby/tiles/[tile]/[[...revision]]/route.ts", import.meta.url), {
    "next/server": nextServer,
    "@/lib/rate-limit": { rateLimit: () => true },
    "@/lib/nearby/tiles": await import("../src/lib/nearby/tiles"),
    "@/lib/supabase/queries/country-map": { getAppV2CountryMarkerRevisionsInMemory: () => [] },
    "@/lib/supabase/app-v2-queries": {
      getAppV2PublicDataRevision: async () => ({ cacheKey: revisions[Math.min(revisionReads++, revisions.length - 1)] }),
      getAppV2PublicNearbyTile: async () => {
        counters.tileReads += 1;
        return {
          markers: [{ slug: "registrering-a", addressLine1: "Testvej 1", postalCode: "1550", city: "København V", latitude: 55.6, longitude: 12.5, capacity: 100, sourceApplicationCode: "320" }],
          labels: { "320": "Kontor" },
        };
      },
    },
  });
}

function get(route: TileRoute, url: string, tile: string, revision?: string[]) {
  return route.GET(new nextServer.NextRequest(url), { params: Promise.resolve({ tile, revision }) });
}

test("a stable tile is CDN-cacheable and carries the revision", async () => {
  const route = await loadRoute(["publication-a:1", "publication-a:1"]);
  const response = await get(route, "https://findbeskyttelsesrum.dk/api/app-v2/nearby/tiles/222_31", "222_31");
  assert.equal(response.status, 200);
  assert.match(response.headers.get("Cache-Control") ?? "", /s-maxage=300/);
  const body = await response.json();
  assert.equal(body.revision, "publication-a:1");
  assert.deepEqual(body.rows[0], ["registrering-a", "Testvej 1", "1550", "København V", 55.6, 12.5, 100, "320"]);
});

test("query strings are rejected before any database read, so the cache cannot be busted", async () => {
  const counters = { tileReads: 0 };
  const route = await loadRoute(["publication-a:1"], counters);
  const response = await get(route, "https://findbeskyttelsesrum.dk/api/app-v2/nearby/tiles/222_31?nonce=1", "222_31");
  assert.equal(response.status, 400);
  assert.equal(response.headers.get("Cache-Control"), "private, no-store");
  assert.equal(counters.tileReads, 0);
});

test("a revision change while the tile is built is never cached", async () => {
  const route = await loadRoute(["publication-a:1", "publication-b:2"]);
  const response = await get(route, "https://findbeskyttelsesrum.dk/api/app-v2/nearby/tiles/222_31", "222_31");
  assert.equal(response.status, 503);
  assert.equal(response.headers.get("Cache-Control"), "private, no-store");
});

test("tile keys outside the grid are rejected", async () => {
  const route = await loadRoute(["publication-a:1"]);
  const response = await get(route, "https://findbeskyttelsesrum.dk/api/app-v2/nearby/tiles/0_0", "0_0");
  assert.equal(response.status, 400);
});

test("a tile pinned to the current revision is kept by the CDN for an hour at most", async () => {
  const route = await loadRoute(["publication-b:2", "publication-b:2"]);
  const response = await get(route, "https://findbeskyttelsesrum.dk/api/app-v2/nearby/tiles/222_31/2", "222_31", ["2"]);
  assert.equal(response.status, 200);
  assert.match(response.headers.get("Cache-Control") ?? "", /s-maxage=3600(?!\d)/);
  assert.equal((await response.json()).revision, "publication-b:2");
});

test("a tile pinned to another revision is refused before the tile is read", async () => {
  const counters = { tileReads: 0 };
  const route = await loadRoute(["publication-b:2"], counters);
  const response = await get(route, "https://findbeskyttelsesrum.dk/api/app-v2/nearby/tiles/222_31/1", "222_31", ["1"]);
  assert.equal(response.status, 409);
  assert.equal(response.headers.get("Cache-Control"), "private, no-store");
  assert.equal((await response.json()).currentRevision, 2);
  assert.equal(counters.tileReads, 0);
});

test("malformed revision segments are rejected", async () => {
  const route = await loadRoute(["publication-b:2"]);
  for (const revision of [["0"], ["abc"], ["2", "3"], ["publication-b:2"], ["01"]]) {
    const response = await get(route, "https://findbeskyttelsesrum.dk/api/app-v2/nearby/tiles/222_31/x", "222_31", revision);
    assert.equal(response.status, 400, revision.join("/"));
  }
});

async function loadCountingRoute(inMemory: string[], readRevision: () => Promise<{ cacheKey: string }>) {
  const counters = { revisionReads: 0 };
  const route = await loadServerModule<TileRoute>(new URL("../src/app/api/app-v2/nearby/tiles/[tile]/[[...revision]]/route.ts", import.meta.url), {
    "next/server": nextServer,
    "@/lib/rate-limit": { rateLimit: () => true },
    "@/lib/nearby/tiles": await import("../src/lib/nearby/tiles"),
    "@/lib/supabase/queries/country-map": { getAppV2CountryMarkerRevisionsInMemory: () => inMemory },
    "@/lib/supabase/app-v2-queries": {
      getAppV2PublicDataRevision: () => {
        counters.revisionReads += 1;
        return readRevision();
      },
      getAppV2PublicNearbyTile: async () => ({ markers: [], labels: {} }),
    },
  });
  return { route, counters };
}

const tileUrl = "https://findbeskyttelsesrum.dk/api/app-v2/nearby/tiles/222_31";

test("ten tiles asked for at once share one revision lookup once the list in memory is confirmed", async () => {
  const { route, counters } = await loadCountingRoute(["publication-a:1"], async () => ({ cacheKey: "publication-a:1" }));
  // The first tile confirms the list against the live revision: two lookups.
  assert.equal((await get(route, tileUrl, "222_31")).status, 200);
  assert.equal(counters.revisionReads, 2);
  const responses = await Promise.all(Array.from({ length: 10 }, () => get(route, tileUrl, "222_31")));
  assert.deepEqual(responses.map((response) => response.status), Array(10).fill(200));
  assert.equal(counters.revisionReads, 2);
});

test("a list that loaded while the revision changed is never trusted afterwards", async () => {
  const inMemory: string[] = [];
  const answers = ["publication-a:1", "publication-b:2"];
  let reads = 0;
  const { route } = await loadCountingRoute(inMemory, async () => ({ cacheKey: answers[Math.min(reads++, answers.length - 1)] }));
  // The publication lands while the first tile loads the list.
  assert.equal((await get(route, tileUrl, "222_31")).status, 503);
  // The store now holds that list under the old revision.
  inMemory.push("publication-a:1");
  const next = await get(route, tileUrl, "222_31");
  assert.equal(next.status, 200);
  assert.equal((await next.json()).revision, "publication-b:2");
  // A tile pinned to the old revision is refused, not served from the held list.
  assert.equal((await get(route, `${tileUrl}/1`, "222_31", ["1"])).status, 409);
});

test("the revision is read again after the tile when the list was not in memory", async () => {
  const { route, counters } = await loadCountingRoute([], async () => ({ cacheKey: "publication-a:1" }));
  assert.equal((await get(route, tileUrl, "222_31")).status, 200);
  assert.equal(counters.revisionReads, 2);
});

test("a failed revision lookup is not kept for the next tile", async (t) => {
  t.mock.method(console, "error", () => undefined);
  let fail = true;
  const { route, counters } = await loadCountingRoute(["publication-a:1"], async () => {
    if (fail) throw new Error("simulated database outage");
    return { cacheKey: "publication-a:1" };
  });
  // Answered from memory, briefly shared, while the lookup fails.
  const during = await get(route, tileUrl, "222_31");
  assert.equal(during.headers.get("Cache-Control"), "public, max-age=30, s-maxage=60");
  fail = false;
  const after = await get(route, tileUrl, "222_31");
  assert.match(after.headers.get("Cache-Control") ?? "", /s-maxage=300/);
  // One failed lookup, then a new one before the tile and one to confirm the list.
  assert.equal(counters.revisionReads, 3);
});
