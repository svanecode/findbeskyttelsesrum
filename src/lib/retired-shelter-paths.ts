/**
 * Paths of registrations removed from BBR, as SHA-256 hashes, for src/proxy.ts.
 *
 * The list is small and changes at most once a day. Each server instance used
 * to read it from the database itself, and a cold instance waited for it:
 * on 14 December 2026 that was 790 calls and 22 statement timeouts in a day,
 * the only timeouts left in production (one uncontended call took 578 ms of
 * the 800 ms a first load gets). The proxy now fetches the list from the
 * site's own route (retiredShelterPathsRoute), which reads the database once
 * per data revision through the shared data cache and is answered by the CDN
 * in between. The data cache itself is not used here: the proxy runs outside
 * the app's server and Next.js documents no data cache for it.
 *
 * An instance keeps the list in memory and refreshes it in the background, so
 * a page view costs one hash and a set lookup. Any failure leaves the list as
 * it was (empty at first), so detail pages always keep working.
 */

export const retiredShelterPathsRoute = "/api/app-v2/retired-paths";
export const retiredShelterPathsContract = "retired-shelter-paths-v1";

export type RetiredShelterPathsPayload = { contract: typeof retiredShelterPathsContract; hashes: string[] };

// A refresh is a CDN hit now, not a database call, so the list is refreshed
// every ten minutes again (it was an hour while each refresh read the database).
const refreshAfterMs = 10 * 60 * 1000;
const retryAfterFailureMs = 60 * 1000;
const firstLoadTimeoutMs = 800;

type Cache = { hashes: Set<string>; expiresAt: number };

let cache: Cache | null = null;
let refreshing: Promise<Cache> | null = null;

// PostgREST returns at most 1000 rows per request, so the list is read in pages.
const pageSize = 1000;

/**
 * The whole list from the database, for the route. Throws on any failure so
 * that a failed read is never stored in the data cache or on the CDN.
 */
export async function readRetiredShelterPathHashes(env: { url: string; publishableKey: string }): Promise<string[]> {
  const hashes: string[] = [];
  for (let offset = 0; ; offset += pageSize) {
    const endpoint = `${env.url.replace(/\/$/, "")}/rest/v1/rpc/retired_shelter_path_hashes_v1`
      + `?order=path_hash.asc&limit=${pageSize}&offset=${offset}`;
    const response = await fetch(endpoint, {
      method: "POST",
      headers: {
        apikey: env.publishableKey,
        Authorization: `Bearer ${env.publishableKey}`,
        "Content-Type": "application/json",
        "Content-Profile": "app_v2",
        "Accept-Profile": "app_v2",
      },
      body: "{}",
      signal: AbortSignal.timeout(5000),
    });
    if (!response.ok) throw new Error(`status ${response.status}`);
    const rows = (await response.json()) as Array<{ path_hash?: unknown }>;
    for (const row of rows) if (typeof row.path_hash === "string") hashes.push(row.path_hash);
    if (rows.length < pageSize) break;
  }
  return hashes;
}

async function loadHashes(origin: string): Promise<Cache> {
  try {
    const response = await fetch(`${origin}${retiredShelterPathsRoute}`, {
      headers: { Accept: "application/json" },
      signal: AbortSignal.timeout(5000),
    });
    if (!response.ok) throw new Error(`status ${response.status}`);
    const payload = (await response.json()) as Partial<RetiredShelterPathsPayload> | null;
    // Anything else (a login page of a protected preview, an error body) must
    // not empty a list that is already in memory.
    if (payload?.contract !== retiredShelterPathsContract || !Array.isArray(payload.hashes)) {
      throw new Error("unexpected payload");
    }
    const hashes = new Set(payload.hashes.filter((hash): hash is string => typeof hash === "string"));
    return { hashes, expiresAt: Date.now() + refreshAfterMs };
  } catch {
    return { hashes: cache?.hashes ?? new Set(), expiresAt: Date.now() + retryAfterFailureMs };
  }
}

function refresh(origin: string) {
  refreshing ??= loadHashes(origin).then((next) => {
    cache = next;
    refreshing = null;
    return next;
  });
  return refreshing;
}

export async function sha256Hex(value: string) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/**
 * True when the slug belongs to a registration removed from BBR. `origin` is
 * the site's own origin, where the list route is served.
 */
export async function isRetiredShelterPath(slug: string, origin: string) {
  let current = cache;
  if (!current) {
    const timeout = new Promise<null>((resolve) => setTimeout(() => resolve(null), firstLoadTimeoutMs));
    current = await Promise.race([refresh(origin), timeout]);
    if (!current) return false;
  } else if (current.expiresAt < Date.now()) {
    void refresh(origin);
  }
  if (current.hashes.size === 0) return false;
  return current.hashes.has(await sha256Hex(slug));
}
