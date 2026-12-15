import { NextRequest, NextResponse } from "next/server";

import { consumeDistributedRateLimit } from "@/lib/distributed-rate-limit";
import { buildCountryMapFeatures } from "@/lib/maps/country-map-features";
import { quantizeCountryMapViewport } from "@/lib/maps/country-map-viewport";
import { rateLimit } from "@/lib/rate-limit";
import {
  getAppV2PublicCountryMarkersForRevision,
  getAppV2PublicDataRevision,
} from "@/lib/supabase/app-v2-queries";
import { getAppV2CountryMarkerRevisionsInMemory } from "@/lib/supabase/queries/country-map";
import type { CountryMapFeaturesResponse, CountryMapViewport } from "@/types/country-map";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const allowedQueryParameters = new Set([
  "format",
  "revision",
  "north",
  "south",
  "east",
  "west",
  "zoom",
]);
const viewportKeys = ["north", "south", "east", "west", "zoom"] as const;

// A successful response is fully determined by its URL: the data revision and
// the quantized viewport are both query parameters. The CDN can therefore
// share it between visitors (every first /kort load requests the same default
// view). Keep the shared lifetime short: a tab still holding an older revision
// must reach the function again soon, so the revision check can answer 409
// and the map reloads corrected data after moderation or an import.
function sharedCacheHeaders(revision: string) {
  return {
    "Cache-Control": "public, max-age=60, s-maxage=300, stale-while-revalidate=60",
    "X-Public-Data-Revision": revision,
  };
}

// Answered from memory while the revision could not be confirmed (database
// down). Shared briefly, so the CDN absorbs the outage without keeping an
// unconfirmed answer for long once the database is back.
function unconfirmedRevisionHeaders(revision: string) {
  return {
    "Cache-Control": "public, max-age=30, s-maxage=60",
    "X-Public-Data-Revision": revision,
  };
}

function featuresPayload(
  revision: string,
  result: ReturnType<typeof buildCountryMapFeatures>,
  viewport: CountryMapViewport,
): CountryMapFeaturesResponse {
  return {
    contract: "country-map-features-v2",
    datasetRevision: revision,
    features: result.features,
    generatedAt: new Date().toISOString(),
    mode: result.mode,
    availableCount: result.availableCount,
    featureCount: result.featureCount,
    markerCount: result.markerCount,
    clusterCount: result.clusterCount,
    clusteredRegistrationCount: result.clusteredRegistrationCount,
    truncated: result.truncated,
    viewport,
  };
}

function noStoreHeaders(revision?: string) {
  return {
    "Cache-Control": "private, no-store",
    ...(revision ? { "X-Public-Data-Revision": revision } : {}),
  };
}

function parseRequest(request: NextRequest) {
  const search = request.nextUrl.searchParams;
  for (const key of search.keys()) {
    if (!allowedQueryParameters.has(key)) {
      throw new RangeError(`Ukendt queryparameter: ${key}.`);
    }
  }

  for (const key of allowedQueryParameters) {
    if (search.getAll(key).length > 1) {
      throw new RangeError(`Queryparameteren ${key} må kun angives én gang.`);
    }
  }

  if (search.get("format") !== "features") {
    throw new RangeError("Kortformatet skal være features.");
  }

  const revision = search.get("revision")?.trim() ?? "";
  if (!revision || revision.length > 128 || !/^[a-z0-9:-]+$/i.test(revision)) {
    throw new RangeError("En gyldig datarevision er påkrævet.");
  }

  if (viewportKeys.some((key) => !search.has(key))) {
    throw new RangeError("Alle viewportfelter er påkrævet.");
  }

  const viewport = Object.fromEntries(
    viewportKeys.map((key) => [key, Number(search.get(key))]),
  ) as CountryMapViewport;
  if (!Object.values(viewport).every(Number.isFinite)) {
    throw new RangeError("Viewportfelter skal være tal.");
  }
  if (viewport.north <= viewport.south || viewport.east <= viewport.west) {
    throw new RangeError("Viewportgrænserne er ugyldige.");
  }
  if (
    viewport.south < -90
    || viewport.north > 90
    || viewport.west < -180
    || viewport.east > 180
  ) {
    throw new RangeError("Viewportgrænserne ligger uden for kortet.");
  }
  if (!Number.isInteger(viewport.zoom) || viewport.zoom < 5 || viewport.zoom > 18) {
    throw new RangeError("Zoomniveauet er ugyldigt.");
  }

  return {
    requestedRevision: revision,
    viewport: quantizeCountryMapViewport(viewport),
  };
}

function rateLimitedResponse(retryAfterSeconds: number) {
  return NextResponse.json(
    { error: "For mange kortforespørgsler. Vent et øjeblik, og prøv igen.", code: "RATE_LIMITED" },
    {
      status: 429,
      headers: {
        ...noStoreHeaders(),
        "Retry-After": String(retryAfterSeconds),
      },
    },
  );
}

export async function GET(request: NextRequest) {
  if (!rateLimit(request, { maxRequests: 120, windowMs: 60_000 }, "country-map")) {
    return rateLimitedResponse(60);
  }

  try {
    const parsed = parseRequest(request);
    const sharedLimit = await consumeDistributedRateLimit(
      request,
      { maxRequests: 120, windowMs: 60_000 },
      "country-map",
    );
    if (!sharedLimit.allowed) {
      return rateLimitedResponse(sharedLimit.retryAfterSeconds);
    }

    let currentRevision: { cacheKey: string };
    try {
      currentRevision = await getAppV2PublicDataRevision();
    } catch (error) {
      // With the database down the instance may still hold the whole list.
      // Only the revision the visitor asked for is answered from it: whether
      // another revision is current cannot be known, so nothing is said about it.
      if (!getAppV2CountryMarkerRevisionsInMemory().includes(parsed.requestedRevision)) throw error;
      console.error("[country-shelters] Revision lookup failed, answering from memory:",
        error instanceof Error ? error.name : "unknown");
      const held = buildCountryMapFeatures(
        await getAppV2PublicCountryMarkersForRevision(parsed.requestedRevision),
        parsed.viewport,
      );
      return NextResponse.json(
        featuresPayload(parsed.requestedRevision, held, parsed.viewport),
        { headers: unconfirmedRevisionHeaders(parsed.requestedRevision) },
      );
    }
    if (parsed.requestedRevision !== currentRevision.cacheKey) {
      return NextResponse.json(
        {
          error: "Kortets dataversion er ændret. Hent kortet igen med den aktuelle revision.",
          code: "COUNTRY_MAP_REVISION_CHANGED",
          currentRevision: currentRevision.cacheKey,
        },
        { status: 409, headers: noStoreHeaders(currentRevision.cacheKey) },
      );
    }

    const { viewport } = parsed;
    // The registrations are read once per data revision; the viewport is
    // answered in memory, so a map request does not reach the database.
    const result = buildCountryMapFeatures(
      await getAppV2PublicCountryMarkersForRevision(currentRevision.cacheKey),
      viewport,
    );
    const payload = featuresPayload(currentRevision.cacheKey, result, viewport);

    return NextResponse.json(payload, {
      headers: sharedCacheHeaders(currentRevision.cacheKey),
    });
  } catch (error) {
    if (error instanceof RangeError) {
      return NextResponse.json(
        { error: error.message, code: "INVALID_COUNTRY_MAP_REQUEST" },
        { status: 400, headers: noStoreHeaders() },
      );
    }

    console.error("[country-shelters] Failed to load map features:", error);
    return NextResponse.json(
      {
        error: "Kunne ikke hente kortmarkører lige nu.",
        code: "COUNTRY_SHELTERS_FETCH_FAILED",
      },
      { status: 502, headers: noStoreHeaders() },
    );
  }
}
