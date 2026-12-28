import type { Metadata } from 'next'
import { notFound, redirect } from 'next/navigation'

import { getMunicipalityPagePath, paginateMunicipalityGroups, parseMunicipalityPage } from '@/lib/municipalities/pagination'
import { filterMunicipalityGroups, getMunicipalitySearchPath, parseMunicipalitySearchQuery } from '@/lib/municipalities/search'
import {
  filterMunicipalityGroupsByTown,
  findMunicipalityTown,
  getMunicipalityTownPath,
  getMunicipalityTowns,
} from '@/lib/municipalities/towns'
import { createPageMetadata } from '@/lib/seo/metadata'
import { siteUrl } from '@/lib/seo/site'
import {
  getAppV2MunicipalityBySlug,
  getAppV2PublicMunicipalityShelters,
  groupMunicipalityShelters,
} from '@/lib/supabase/app-v2-queries'
import KommuneView from '../kommune-view'

/**
 * Search across all of a municipality's addresses, or one of its towns.
 * Visitors reach it as /kommune/<slug>?q=...&side=... or ?by=...&side=..., which src/proxy.ts rewrites to this route.
 */

/** A search wins over a town, so a URL with both has one meaning. */
async function getTown(municipalityId: string, query: string, by: string | string[] | undefined) {
  if (query || !by) return null
  const groups = groupMunicipalityShelters(await getAppV2PublicMunicipalityShelters(municipalityId))
  return findMunicipalityTown(groups, parseMunicipalitySearchQuery(by))
}

type Props = {
  params: Promise<{ slug: string }>
  searchParams: Promise<{ q?: string | string[]; by?: string | string[]; side?: string | string[] }>
}

export async function generateMetadata({ params, searchParams }: Props): Promise<Metadata> {
  const [{ slug }, { q, by }] = await Promise.all([params, searchParams])
  const municipality = await getAppV2MunicipalityBySlug(slug)
  if (!municipality) return { title: 'Kommune ikke fundet', robots: { index: false, follow: false } }

  const query = parseMunicipalitySearchQuery(q)
  const town = await getTown(municipality.id, query, by)
  if (town) {
    const metadata = createPageMetadata({
      title: `Beskyttelsesrum i ${town}`,
      description: `BBR-registreringer af sikringsrumspladser i ${town}, ${municipality.name}.`,
      path: getMunicipalityPagePath(municipality.slug, 1),
      index: false,
      follow: true,
    })
    // A shared link must keep the town: Facebook previews and links og:url.
    return {
      ...metadata,
      openGraph: {
        ...metadata.openGraph,
        url: new URL(getMunicipalityTownPath(municipality.slug, town), siteUrl).toString(),
      },
    }
  }
  return createPageMetadata({
    title: query ? `Søgning efter "${query}" i ${municipality.name}` : `Beskyttelsesrum i ${municipality.name}`,
    description: `Søg i BBR-registreringer af sikringsrumspladser i ${municipality.name}.`,
    // Search pages point search engines at the municipality page.
    path: getMunicipalityPagePath(municipality.slug, 1),
    index: false,
    follow: true,
  })
}

export default async function KommuneSearchPage({ params, searchParams }: Props) {
  const [{ slug }, { q, by, side }] = await Promise.all([params, searchParams])
  const municipality = await getAppV2MunicipalityBySlug(slug)
  if (!municipality) notFound()

  const query = parseMunicipalitySearchQuery(q)
  const town = await getTown(municipality.id, query, by)
  if (!query && !town) redirect(getMunicipalityPagePath(municipality.slug, 1))

  const requestedPage = parseMunicipalityPage(Array.isArray(side) ? side[0] : side) ?? 1
  const shelters = await getAppV2PublicMunicipalityShelters(municipality.id)
  const groups = groupMunicipalityShelters(shelters)
  const matches = town ? filterMunicipalityGroupsByTown(groups, town) : filterMunicipalityGroups(groups, query)
  const pagination = paginateMunicipalityGroups(matches, requestedPage)
  // A page past the end (an old link after new data) falls back to the first page.
  if (!pagination) {
    redirect(town ? getMunicipalityTownPath(municipality.slug, town) : getMunicipalitySearchPath(municipality.slug, query))
  }

  return (
    <KommuneView
      municipality={municipality}
      shelters={shelters}
      pagination={pagination}
      towns={getMunicipalityTowns(groups)}
      selectedTown={town ?? ''}
      searchQuery={query}
    />
  )
}
