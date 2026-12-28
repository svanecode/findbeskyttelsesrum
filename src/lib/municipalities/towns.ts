import { normalizeMunicipalitySearchText } from "@/lib/municipalities/search";

/**
 * Shortcuts to one town in a municipality: /kommune/<slug>?by=<town>&side=<n>.
 * src/proxy.ts rewrites it to the same dynamic route as the search. It is not
 * a text search, because "København K" as words also matches København N.
 */

export type MunicipalityTown = { name: string; addressCount: number };

export const municipalityTownShortcutLimit = 6;

type TownGroup = { city: string };

/** Every town with addresses, most addresses first. */
export function getMunicipalityTowns(groups: TownGroup[]): MunicipalityTown[] {
  const towns = new Map<string, MunicipalityTown>();
  for (const group of groups) {
    const name = group.city.trim();
    const key = normalizeMunicipalitySearchText(name);
    if (!key) continue;
    const town = towns.get(key);
    if (town) town.addressCount += 1;
    else towns.set(key, { name, addressCount: 1 });
  }
  return [...towns.values()].sort((a, b) =>
    b.addressCount - a.addressCount || a.name.localeCompare(b.name, "da-DK"));
}

/** The town as the data spells it, or null when the municipality has no such town. */
export function findMunicipalityTown(groups: TownGroup[], value: string) {
  const key = normalizeMunicipalitySearchText(value);
  return key ? getMunicipalityTowns(groups).find((town) => normalizeMunicipalitySearchText(town.name) === key)?.name ?? null : null;
}

export function filterMunicipalityGroupsByTown<T extends TownGroup>(groups: T[], town: string): T[] {
  const key = normalizeMunicipalitySearchText(town);
  return groups.filter((group) => normalizeMunicipalitySearchText(group.city) === key);
}

export function getMunicipalityTownPath(slug: string, town: string, page = 1) {
  const params = new URLSearchParams({ by: town });
  if (page > 1) params.set("side", String(page));
  return `/kommune/${encodeURIComponent(slug)}?${params.toString()}`;
}
