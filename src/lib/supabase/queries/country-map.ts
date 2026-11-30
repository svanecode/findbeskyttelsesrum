import { createAppV2PublicClient } from "@/lib/app-v2-public";
import { readForRevision } from "./public-data-cache";
import { sitemapShelterPageSize } from "./shared";

export type AppV2CountryShelterMarker = {
  slug: string;
  name: string;
  addressLine1: string;
  postalCode: string;
  city: string;
  capacity: number;
  sourceApplicationCode: string | null;
  latitude: number;
  longitude: number;
};

type CountryShelterMarkerRow = {
  id: string;
  slug: string;
  name: string;
  address_line1: string | null;
  postal_code: string | null;
  city: string | null;
  latitude: number | string | null;
  longitude: number | string | null;
  capacity: number | string | null;
  source_application_code: string | null;
};

function normalizeCountryShelterMarker(row: CountryShelterMarkerRow): AppV2CountryShelterMarker | null {
  const latitude = row.latitude === null || row.latitude === undefined ? Number.NaN : Number(row.latitude);
  const longitude = row.longitude === null || row.longitude === undefined ? Number.NaN : Number(row.longitude);

  if (!Number.isFinite(latitude) || !Number.isFinite(longitude)) {
    return null;
  }

  const capacityValue =
    row.capacity === null || row.capacity === undefined ? Number.NaN : Number(row.capacity);
  const capacity = Number.isFinite(capacityValue) ? Math.trunc(capacityValue) : 0;

  const addressLine1 = (row.address_line1 ?? "").trim();
  const postalCode = (row.postal_code ?? "").trim();
  const city = (row.city ?? "").trim();

  return {
    slug: row.slug,
    name: row.name,
    addressLine1,
    postalCode,
    city,
    capacity,
    sourceApplicationCode: row.source_application_code,
    latitude,
    longitude,
  };
}

export type AppV2CountryShelterMarkerBounds = {
  north: number;
  south: number;
  east: number;
  west: number;
};

const countryMarkerColumns =
  "id, slug, name, address_line1, postal_code, city, latitude, longitude, capacity, source_application_code";
// Far above the ~11 pages the public registrations fill; only stops a runaway loop.
const maximumCountryMarkerPages = 100;

async function readCountryMarkerPage(page: number) {
  const from = page * sitemapShelterPageSize;
  const { data, error } = await createAppV2PublicClient()
    .from("country_marker_public_v2")
    .select(countryMarkerColumns)
    .order("latitude", { ascending: true })
    .order("longitude", { ascending: true })
    .order("slug", { ascending: true })
    .range(from, from + sitemapShelterPageSize - 1);

  if (error) {
    throw new Error(`Could not load app_v2 country shelter markers: ${error.message}`);
  }

  const rows = (data ?? []) as CountryShelterMarkerRow[];
  return {
    markers: rows
      .map(normalizeCountryShelterMarker)
      .filter((marker): marker is AppV2CountryShelterMarker => marker !== null),
    isLastPage: rows.length < sitemapShelterPageSize,
  };
}

/** One more attempt, so a single statement timeout does not fail the whole list. */
async function readCountryMarkerPageWithRetry(page: number) {
  try {
    return await readCountryMarkerPage(page);
  } catch {
    return readCountryMarkerPage(page);
  }
}

// Pages are read a few at a time: the first visitor after a new revision waits
// for the whole list, and one page costs the database about as much as one
// map request did before.
const countryMarkerPagesAtOnce = 4;

async function loadCountryMarkersForRevision(revision: string) {
  const markers: AppV2CountryShelterMarker[] = [];
  for (let first = 0; first < maximumCountryMarkerPages; first += countryMarkerPagesAtOnce) {
    const pages = Array.from({ length: countryMarkerPagesAtOnce }, (_, index) => first + index);
    // One cache entry per page: the whole list is larger than the 2 MB the
    // Next.js data cache stores per entry.
    const results = await Promise.all(pages.map((page) =>
      readForRevision("country-marker-page", revision, String(page), () => readCountryMarkerPageWithRetry(page))));
    for (const result of results) {
      markers.push(...result.markers);
      if (result.isLastPage) return markers;
    }
  }
  throw new Error("Country marker list did not end within the page limit.");
}

/** Every public registration with coordinates, read live (sanity script). */
export async function getAppV2CountryShelterMarkers(): Promise<AppV2CountryShelterMarker[]> {
  const markers: AppV2CountryShelterMarker[] = [];
  for (let page = 0; page < maximumCountryMarkerPages; page += 1) {
    const result = await readCountryMarkerPage(page);
    markers.push(...result.markers);
    if (result.isLastPage) return markers;
  }
  throw new Error("Country marker list did not end within the page limit.");
}

let countryMarkersInMemory: { revision: string; markers: Promise<AppV2CountryShelterMarker[]> } | null = null;

/**
 * Every public registration with coordinates, ordered by latitude, longitude
 * and slug, for the given revision. The national map answers every
 * viewport from this list (see buildCountryMapFeatures) and the nearby tiles
 * are cut from it, so the database is read once per data revision instead of
 * once per viewport and tile.
 *
 * The pages live in the shared data cache; a server instance also keeps the
 * joined list in memory for the current revision, and concurrent requests
 * share one load. A failed load is not kept.
 */
export function getAppV2PublicCountryMarkersForRevision(revision: string) {
  if (countryMarkersInMemory?.revision === revision) return countryMarkersInMemory.markers;

  const markers = loadCountryMarkersForRevision(revision);
  const entry = { revision, markers };
  countryMarkersInMemory = entry;
  markers.catch(() => {
    if (countryMarkersInMemory === entry) countryMarkersInMemory = null;
  });
  return markers;
}
