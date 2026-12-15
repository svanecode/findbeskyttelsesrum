import { NextRequest, NextResponse } from "next/server";

import {
  readRetiredShelterPathHashes,
  retiredShelterPathsContract,
  type RetiredShelterPathsPayload,
} from "@/lib/retired-shelter-paths";
import { getSupabasePublicEnv } from "@/lib/supabase/env";
import { readPerRevision } from "@/lib/supabase/queries/public-data-cache";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

// The list of removed paths for src/proxy.ts (see src/lib/retired-shelter-paths.ts).
// It holds only hashes that the public database function already returns to
// anyone. The CDN answers the proxy's instances; when its copy is older than
// five minutes it is refreshed in the background, so an instance does not wait
// for this function, and the function reads the database once per data revision.
const sharedCacheControl = "public, max-age=0, s-maxage=300, stale-while-revalidate=600";

function noStore(body: Record<string, unknown>, status: number) {
  return NextResponse.json(body, { status, headers: { "Cache-Control": "private, no-store" } });
}

export async function GET(request: NextRequest) {
  // The CDN caches by full URL; a query string would be a cache miss and, on a
  // new revision, a database read.
  if (request.nextUrl.search) return noStore({ error: "Listen tager ingen parametre." }, 400);

  try {
    const hashes = await readPerRevision(
      "retired-shelter-path-hashes",
      "all",
      () => readRetiredShelterPathHashes(getSupabasePublicEnv()),
    );
    const payload: RetiredShelterPathsPayload = { contract: retiredShelterPathsContract, hashes };
    return NextResponse.json(payload, { headers: { "Cache-Control": sharedCacheControl } });
  } catch (error) {
    // The proxy keeps the list it has and asks again a minute later.
    console.error("[retired-paths] Failed to load list:", error instanceof Error ? error.name : "unknown");
    return noStore({ error: "Listen kunne ikke hentes." }, 502);
  }
}
