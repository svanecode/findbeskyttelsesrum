import { NextRequest, NextResponse } from "next/server";

import { rateLimit } from "@/lib/rate-limit";
import { nearbyTileContract, parseTileKey, revisionCounter, type NearbyTilePayload } from "@/lib/nearby/tiles";
import { getAppV2PublicDataRevision, getAppV2PublicNearbyTile } from "@/lib/supabase/app-v2-queries";
import { getAppV2CountryMarkerRevisionsInMemory } from "@/lib/supabase/queries/country-map";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

// A tile holds only public registration data and no visitor information. The
// CDN shares it between visitors; the lifetime matches the country map so
// moderation and imports reach every visitor within minutes.
const sharedCacheControl = "public, max-age=60, s-maxage=300, stale-while-revalidate=60";
// /tiles/<tile>/<revision> is only answered while that revision is current, so
// its content does not change, but a moderation change bumps the revision and
// the CDN would keep serving the old URL's copy, so it is kept for one hour at
// most (it was a day). Clients use it to refresh the tiles that are still cached
// from before a publication. The database cost is the same: the rows are read
// once per revision; only the route runs again each hour.
const pinnedCacheControl = "public, max-age=3600, s-maxage=3600";

// A tile answered from memory while the revision could not be confirmed
// (database down). Short, so a confirmed answer replaces it soon afterwards.
const unconfirmedCacheControl = "public, max-age=30, s-maxage=60";

// A results page asks for about ten tiles at once, and each used to read the
// live revision twice (measured 17 December 2026: about 5,800 lookups a day,
// 17 % of all database calls). Requests on the same instance now share one
// lookup, and its answer is reused for a few seconds. A failed lookup is not
// kept. The CDN keeps a tile for minutes, so these seconds change nothing a
// visitor can see.
const sharedRevisionMilliseconds = 5_000;
let sharedRevision: { startedAt: number; read: ReturnType<typeof getAppV2PublicDataRevision> } | null = null;

function readSharedRevision() {
  const now = Date.now();
  if (sharedRevision && now - sharedRevision.startedAt < sharedRevisionMilliseconds) return sharedRevision.read;
  const entry = { startedAt: now, read: getAppV2PublicDataRevision() };
  sharedRevision = entry;
  entry.read.catch(() => {
    if (sharedRevision === entry) sharedRevision = null;
  });
  return entry.read;
}

// Revisions whose list in memory has been checked against the live revision
// after it was loaded. A list that finished loading is not enough: if a
// publication landed during the load, the list is held under the old revision
// but may mix two datasets, and only the check afterwards shows that.
const confirmedRevisions = new Set<string>();
const confirmedRevisionsKept = 2;

function confirmRevision(revision: string) {
  confirmedRevisions.delete(revision);
  confirmedRevisions.add(revision);
  while (confirmedRevisions.size > confirmedRevisionsKept) {
    confirmedRevisions.delete(confirmedRevisions.values().next().value as string);
  }
}

function tilePayload(
  tile: string,
  revision: string,
  { markers, labels }: Awaited<ReturnType<typeof getAppV2PublicNearbyTile>>,
): NearbyTilePayload {
  return {
    contract: nearbyTileContract,
    tile,
    revision,
    labels,
    rows: markers.map((marker) => [
      marker.slug,
      marker.addressLine1,
      marker.postalCode,
      marker.city,
      marker.latitude,
      marker.longitude,
      marker.capacity,
      marker.sourceApplicationCode,
    ]),
  };
}

function noStore(body: Record<string, unknown>, status: number) {
  return NextResponse.json(body, { status, headers: { "Cache-Control": "private, no-store" } });
}

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ tile: string; revision?: string[] }> },
) {
  // Cache misses are bounded by the number of tiles; this only stops scripted floods.
  if (!rateLimit(request, { maxRequests: 600, windowMs: 60_000 }, "nearby-tiles")) {
    return noStore({ error: "For mange forespørgsler. Vent et øjeblik, og prøv igen." }, 429);
  }

  // The CDN caches by full URL. Query strings would let a client mint
  // unlimited cache misses for the same tile, so none are accepted.
  if (request.nextUrl.search) return noStore({ error: "Kortflisen tager ingen parametre." }, 400);

  const { tile, revision: revisionSegments } = await params;
  const parsed = parseTileKey(tile);
  if (!parsed) return noStore({ error: "Ugyldig kortflise." }, 400);

  let pinnedRevision: number | null = null;
  if (revisionSegments) {
    const [segment, ...rest] = revisionSegments;
    if (rest.length > 0 || !segment || !/^[1-9]\d{0,14}$/.test(segment)) {
      return noStore({ error: "Ugyldig dataversion." }, 400);
    }
    pinnedRevision = Number(segment);
  }

  try {
    // The tile is cut from the revision's list of registrations. When the
    // list has to be read from the database first, an import or moderation
    // change could land in between and the rows could mix two datasets, so the
    // revision is read again afterwards and a changed revision is never
    // cached. Once that check has passed for a list this instance still holds,
    // the tile is a pure function of the revision and the check is skipped.
    let revisionBefore: { cacheKey: string };
    try {
      revisionBefore = await readSharedRevision();
    } catch (error) {
      // With the database down the instance may still hold the whole list.
      // The tile is then cut from the newest revision in memory (a pinned
      // tile only from its own revision) and shared briefly; whether that
      // revision is still current cannot be known, so 409 is never answered here.
      const held = getAppV2CountryMarkerRevisionsInMemory();
      const heldRevision = pinnedRevision === null
        ? held[0]
        : held.find((revision) => revisionCounter(revision) === pinnedRevision);
      if (!heldRevision) throw error;
      console.error("[nearby-tiles] Revision lookup failed, answering from memory:",
        error instanceof Error ? error.name : "unknown");
      const tileRows = await getAppV2PublicNearbyTile(heldRevision, parsed.bounds);
      return NextResponse.json(tilePayload(tile, heldRevision, tileRows), {
        headers: { "Cache-Control": unconfirmedCacheControl },
      });
    }
    const currentRevision = revisionCounter(revisionBefore.cacheKey);
    if (pinnedRevision !== null && pinnedRevision !== currentRevision) {
      return noStore({ error: "Dataversionen er ikke længere aktuel.", currentRevision }, 409);
    }
    // The rows are shared per revision: the CDN copy expires every five
    // minutes, but refilling it does not read the database again. The tile is
    // cut from the revision's cached list of public registrations.
    const listWasInMemory = getAppV2CountryMarkerRevisionsInMemory().includes(revisionBefore.cacheKey);
    if (!listWasInMemory) confirmedRevisions.delete(revisionBefore.cacheKey);
    const tileRows = await getAppV2PublicNearbyTile(revisionBefore.cacheKey, parsed.bounds);
    if (!confirmedRevisions.has(revisionBefore.cacheKey)) {
      const revisionAfter = await getAppV2PublicDataRevision();
      if (revisionAfter.cacheKey !== revisionBefore.cacheKey) {
        // The next tile must not reuse the revision that just turned out to be old.
        sharedRevision = null;
        return noStore({ error: "Datasættet blev opdateret. Prøv igen." }, 503);
      }
      confirmRevision(revisionBefore.cacheKey);
    }
    return NextResponse.json(tilePayload(tile, revisionBefore.cacheKey, tileRows), {
      headers: { "Cache-Control": pinnedRevision === null ? sharedCacheControl : pinnedCacheControl },
    });
  } catch (error) {
    console.error("[nearby-tiles] Failed to load tile:", error instanceof Error ? error.name : "unknown");
    return noStore({ error: "Kortflisen kunne ikke hentes." }, 502);
  }
}
