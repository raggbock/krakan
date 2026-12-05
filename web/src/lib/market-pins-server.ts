import type { SupabaseClient } from '@supabase/supabase-js'
import { toPins, type MarketPin } from './market-pins'

// The RPC sorts by distance from a point; the browser re-sorts from the
// visitor's position, so any point works as long as the radius covers Sweden.
const SWEDEN_CENTER = { lat: 62, lng: 15 }
const RADIUS_KM = 2000
const PAGE_SIZE = 1000 // PostgREST's max rows per response

type NearbyRpcRow = {
  id: string
  name: string
  description: string | null
  city: string
  is_permanent: boolean
  latitude: number
  longitude: number
  distance_km: number
  published_at: string | null
  slug?: string | null
}

/**
 * Every published market, for /data/loppisar.json. Pages through the RPC:
 * PostgREST silently stops at 1000 rows, which hid the farthest markets from
 * the map once there were more than that.
 */
export async function loadAllMarketPins(supabase: SupabaseClient): Promise<MarketPin[]> {
  const rows: NearbyRpcRow[] = []
  for (let from = 0; ; from += PAGE_SIZE) {
    const { data, error } = await supabase
      .rpc('nearby_flea_markets', { lat: SWEDEN_CENTER.lat, lng: SWEDEN_CENTER.lng, radius_km: RADIUS_KM })
      .range(from, from + PAGE_SIZE - 1)
    if (error) throw error
    rows.push(...((data ?? []) as NearbyRpcRow[]))
    if (!data || data.length < PAGE_SIZE) break
  }
  return toPins(
    rows.map((r) => ({
      id: r.id,
      name: r.name,
      description: r.description ?? '',
      city: r.city,
      isPermanent: r.is_permanent,
      latitude: r.latitude,
      longitude: r.longitude,
      distanceKm: r.distance_km,
      publishedAt: r.published_at,
      slug: r.slug ?? null,
    })),
  )
}
