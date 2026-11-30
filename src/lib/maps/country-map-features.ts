import type {
  CountryMapClusterFeature,
  CountryMapFeature,
  CountryMapShelterMarker,
  CountryMapViewport,
} from "@/types/country-map";

/**
 * Builds the national map's features for one viewport from the full list of
 * public registrations, in memory.
 *
 * The database used to do this per viewport (get_country_map_features_public_v1),
 * but the public view behind it cannot use an index for the viewport: every
 * call read and filtered all ~23,600 registrations (about 250 ms), and under
 * load those calls ran into the 3 second statement timeout (30 November 2026).
 * The list is now read once per data revision and each viewport is answered
 * here. The rules are the same as in that function:
 *
 * - Zoom 5-9: registrations are gathered in fixed geographic cells. A cell
 *   with several registrations is a cluster; a cell with one is a marker.
 * - Zoom 10-18: the registrations themselves.
 * - At most `limit` features, with the number available in the area and
 *   whether the answer was cut short.
 */

export type CountryMapFeatureResult = {
  features: CountryMapFeature[];
  mode: "clusters" | "markers";
  availableCount: number;
  featureCount: number;
  markerCount: number;
  clusterCount: number;
  clusteredRegistrationCount: number;
  truncated: boolean;
};

export const countryMapFeatureLimit = 5000;

/** Cell size in degrees for the zoom levels that cluster; null from zoom 10. */
export function countryMapClusterCell(zoom: number) {
  if (zoom <= 6) return { latitude: 0.4, longitude: 0.8 };
  if (zoom === 7) return { latitude: 0.2, longitude: 0.4 };
  if (zoom === 8) return { latitude: 0.1, longitude: 0.2 };
  if (zoom === 9) return { latitude: 0.05, longitude: 0.1 };
  return null;
}

function toMarkerFeature(marker: CountryMapShelterMarker): CountryMapFeature {
  return {
    kind: "marker",
    slug: marker.slug,
    name: marker.name,
    addressLine1: marker.addressLine1,
    postalCode: marker.postalCode,
    city: marker.city,
    capacity: marker.capacity,
    sourceApplicationCode: marker.sourceApplicationCode ?? null,
    latitude: marker.latitude,
    longitude: marker.longitude,
  };
}

type Cell = {
  gridY: number;
  gridX: number;
  first: CountryMapShelterMarker;
  count: number;
  capacity: number;
  latitudeSum: number;
  longitudeSum: number;
  north: number;
  south: number;
  east: number;
  west: number;
};

/**
 * `markers` must be every public registration with coordinates, ordered by
 * latitude, longitude and slug (the order the database returns them in), so
 * the marker mode needs no sorting of its own.
 */
export function buildCountryMapFeatures(
  markers: readonly CountryMapShelterMarker[],
  viewport: CountryMapViewport,
  limit = countryMapFeatureLimit,
): CountryMapFeatureResult {
  const bounded = markers.filter((marker) =>
    marker.latitude >= viewport.south
    && marker.latitude <= viewport.north
    && marker.longitude >= viewport.west
    && marker.longitude <= viewport.east);
  const cell = countryMapClusterCell(viewport.zoom);

  if (!cell) {
    const features = bounded.slice(0, limit).map(toMarkerFeature);
    return {
      features,
      mode: "markers",
      availableCount: bounded.length,
      featureCount: features.length,
      markerCount: features.length,
      clusterCount: 0,
      clusteredRegistrationCount: 0,
      truncated: bounded.length > features.length,
    };
  }

  const cells = new Map<string, Cell>();
  for (const marker of bounded) {
    const gridY = Math.floor((marker.latitude + 90) / cell.latitude);
    const gridX = Math.floor((marker.longitude + 180) / cell.longitude);
    const key = `${gridY}:${gridX}`;
    const existing = cells.get(key);
    if (!existing) {
      cells.set(key, {
        gridY,
        gridX,
        first: marker,
        count: 1,
        capacity: marker.capacity,
        latitudeSum: marker.latitude,
        longitudeSum: marker.longitude,
        north: marker.latitude,
        south: marker.latitude,
        east: marker.longitude,
        west: marker.longitude,
      });
      continue;
    }
    existing.count += 1;
    existing.capacity += marker.capacity;
    existing.latitudeSum += marker.latitude;
    existing.longitudeSum += marker.longitude;
    existing.north = Math.max(existing.north, marker.latitude);
    existing.south = Math.min(existing.south, marker.latitude);
    existing.east = Math.max(existing.east, marker.longitude);
    existing.west = Math.min(existing.west, marker.longitude);
  }

  const ordered = Array.from(cells.values()).sort((a, b) => a.gridY - b.gridY || a.gridX - b.gridX);
  const limited = ordered.slice(0, limit);
  let markerCount = 0;
  let clusteredRegistrationCount = 0;
  const features = limited.map((entry): CountryMapFeature => {
    if (entry.count === 1) {
      markerCount += 1;
      return toMarkerFeature(entry.first);
    }
    clusteredRegistrationCount += entry.count;
    const cluster: CountryMapClusterFeature = {
      kind: "cluster",
      id: `${viewport.zoom}:${entry.gridY}:${entry.gridX}`,
      latitude: entry.latitudeSum / entry.count,
      longitude: entry.longitudeSum / entry.count,
      north: entry.north,
      south: entry.south,
      east: entry.east,
      west: entry.west,
      count: entry.count,
      capacity: entry.capacity,
    };
    return cluster;
  });

  return {
    features,
    mode: "clusters",
    availableCount: bounded.length,
    featureCount: features.length,
    markerCount,
    clusterCount: features.length - markerCount,
    clusteredRegistrationCount,
    truncated: ordered.length > features.length,
  };
}
