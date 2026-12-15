import { createAppV2PublicClient } from "@/lib/app-v2-public";
import { revisionCounter } from "@/lib/nearby/tiles";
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

// A page read normally ends within the 3 second statement timeout of the
// public role. Every request on the instance waits for the same pending list,
// so a connection that never answers must not hold them all: it is aborted and
// the failed load leaves memory, so the next request starts a new one.
const countryMarkerPageTimeoutMs = 8_000;

// Pages are read two at a time (it was four). Each page is a full ordered scan
// of the public view, and the database has two cores: four scans at once from
// every cold instance after a new revision measured a mean of 1,862 ms and up
// to 5,943 ms per page on 14 December 2026, against a 3 second statement
// timeout. Two keep the first visitor's wait to about six rounds, and reading
// from the shared data cache afterwards stays fast either way.
const countryMarkerPagesAtOnce = 2;

// Two revisions are in use for up to an hour after every import: the map and
// tile routes pass the live revision, the detail pages the hourly cached one.
const countryMarkerRevisionsInMemory = 2;

/** A page read that did not answer in time. Not retried: the caller has waited long enough. */
class CountryMarkerPageTimeoutError extends Error {
  constructor(page: number) {
    super(`Country marker page ${page} did not answer in time.`);
    this.name = "CountryMarkerPageTimeoutError";
  }
}

type CountryMarkerPage = { markers: AppV2CountryShelterMarker[]; isLastPage: boolean };

export type CountryMarkerStoreDependencies = {
  createClient: () => ReturnType<typeof createAppV2PublicClient>;
  readForRevision: typeof readForRevision;
  pageTimeoutMs?: number;
};

type CountryMarkerEntry = {
  markers: Promise<AppV2CountryShelterMarker[]>;
  loaded: boolean;
};

/** Builds the marker reads from their dependencies, so tests can drive them with a fake client and data cache. */
export function createCountryMarkerStore({
  createClient,
  readForRevision: readPageForRevision,
  pageTimeoutMs = countryMarkerPageTimeoutMs,
}: CountryMarkerStoreDependencies) {
  async function readCountryMarkerPage(page: number, signal?: AbortSignal): Promise<CountryMarkerPage> {
    const from = page * sitemapShelterPageSize;
    const query = createClient()
      .from("country_marker_public_v2")
      .select(countryMarkerColumns)
      .order("latitude", { ascending: true })
      .order("longitude", { ascending: true })
      .order("slug", { ascending: true })
      .range(from, from + sitemapShelterPageSize - 1);
    const { data, error } = await (signal ? query.abortSignal(signal) : query);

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

  async function readCountryMarkerPageInTime(page: number) {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    // The race also ends the wait when the client does not react to the abort.
    const timedOut = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(new CountryMarkerPageTimeoutError(page));
      }, pageTimeoutMs);
    });
    try {
      return await Promise.race([readCountryMarkerPage(page, controller.signal), timedOut]);
    } finally {
      clearTimeout(timer);
    }
  }

  /** One more attempt, so a single statement timeout does not fail the whole list. */
  async function readCountryMarkerPageWithRetry(page: number) {
    try {
      return await readCountryMarkerPageInTime(page);
    } catch (error) {
      if (error instanceof CountryMarkerPageTimeoutError) throw error;
      return readCountryMarkerPageInTime(page);
    }
  }

  async function loadCountryMarkersForRevision(revision: string) {
    const markers: AppV2CountryShelterMarker[] = [];
    for (let first = 0; first < maximumCountryMarkerPages; first += countryMarkerPagesAtOnce) {
      const pages = Array.from({ length: countryMarkerPagesAtOnce }, (_, index) => first + index);
      // One cache entry per page: the whole list is larger than the 2 MB the
      // Next.js data cache stores per entry.
      const results = await Promise.all(pages.map((page) =>
        readPageForRevision("country-marker-page", revision, String(page), () => readCountryMarkerPageWithRetry(page))));
      for (const result of results) {
        markers.push(...result.markers);
        if (result.isLastPage) return markers;
      }
    }
    throw new Error("Country marker list did not end within the page limit.");
  }

  /** Every public registration with coordinates, read live (sanity script). */
  async function readAllLive(): Promise<AppV2CountryShelterMarker[]> {
    const markers: AppV2CountryShelterMarker[] = [];
    for (let page = 0; page < maximumCountryMarkerPages; page += 1) {
      const result = await readCountryMarkerPage(page);
      markers.push(...result.markers);
      if (result.isLastPage) return markers;
    }
    throw new Error("Country marker list did not end within the page limit.");
  }

  // Most recently used last. With one slot the two revisions in use after an
  // import replaced each other on every alternation, and an old-revision
  // request could replace the new revision's pending load so that a second
  // full load started.
  const inMemory = new Map<string, CountryMarkerEntry>();

  function forRevision(revision: string) {
    const held = inMemory.get(revision);
    if (held) {
      inMemory.delete(revision);
      inMemory.set(revision, held);
      return held.markers;
    }

    const entry: CountryMarkerEntry = { markers: loadCountryMarkersForRevision(revision), loaded: false };
    inMemory.set(revision, entry);
    // The least recently used revision leaves, so memory never holds more
    // than two lists. A load that is evicted while pending just finishes unused.
    while (inMemory.size > countryMarkerRevisionsInMemory) {
      inMemory.delete(inMemory.keys().next().value as string);
    }
    entry.markers.then(
      () => { entry.loaded = true; },
      () => { if (inMemory.get(revision) === entry) inMemory.delete(revision); },
    );
    return entry.markers;
  }

  /**
   * The revisions whose full list this instance holds, newest first. Routes
   * answer from these when the live revision cannot be read.
   */
  function loadedRevisions() {
    return Array.from(inMemory)
      .filter(([, entry]) => entry.loaded)
      .map(([revision]) => revision)
      .reverse()
      .sort((a, b) => (revisionCounter(b) ?? 0) - (revisionCounter(a) ?? 0));
  }

  return { readAllLive, forRevision, loadedRevisions };
}

const countryMarkerStore = createCountryMarkerStore({
  createClient: createAppV2PublicClient,
  readForRevision,
});

/** Every public registration with coordinates, read live (sanity script). */
export const getAppV2CountryShelterMarkers = countryMarkerStore.readAllLive;

/**
 * Every public registration with coordinates, ordered by latitude, longitude
 * and slug, for the given revision. The national map answers every
 * viewport from this list (see buildCountryMapFeatures) and the nearby tiles
 * are cut from it, so the database is read once per data revision instead of
 * once per viewport and tile.
 *
 * The pages live in the shared data cache; a server instance also keeps the
 * joined list in memory for the two revisions used most recently, and
 * concurrent requests share one load. A failed load is not kept.
 */
export const getAppV2PublicCountryMarkersForRevision = countryMarkerStore.forRevision;

/** Revisions whose list is in memory on this instance, newest first. */
export const getAppV2CountryMarkerRevisionsInMemory = countryMarkerStore.loadedRevisions;
