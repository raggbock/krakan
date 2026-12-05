/**
 * The national market list behind the map and the route builder, served from
 * the ISR cache instead of Supabase.
 *
 * Both used to call the `nearby_flea_markets` RPC with a 2000 km radius from
 * every visitor's browser: all ~1 100 published markets, ~255 kB, once per
 * page view. Supabase counts that as egress, and the Free plan has 5 GB a
 * month. Now /data/loppisar.json fetches the list once an hour, and the
 * browser computes distance and order itself.
 *
 * Small radii (the "nearby" block on a market page) still use the RPC: that
 * runs server-side inside an ISR page and returns a handful of rows.
 */
import type { Coord, FleaMarketNearByView, GeoService } from '@fyndstigen/shared'

export const MARKET_PINS_PATH = '/data/loppisar.json'

/** Lookups at or above this radius cover the whole country and use the cached list. */
export const NATIONAL_RADIUS_KM = 500

/** The map popup clamps the description to two lines, so more is wasted bytes. */
const MAX_DESCRIPTION = 200

/** A market without distanceKm, which only means something relative to the query point. */
export type MarketPin = Omit<FleaMarketNearByView, 'distanceKm'>

export function toPins(markets: FleaMarketNearByView[]): MarketPin[] {
  return markets.map(({ distanceKm: _distance, ...pin }) => ({
    ...pin,
    description:
      pin.description && pin.description.length > MAX_DESCRIPTION
        ? pin.description.slice(0, MAX_DESCRIPTION).trimEnd() + '…'
        : pin.description,
  }))
}

function distanceKm(a: Coord, b: Coord): number {
  const R = 6371
  const rad = Math.PI / 180
  const sinLat = Math.sin(((b.lat - a.lat) * rad) / 2)
  const sinLng = Math.sin(((b.lng - a.lng) * rad) / 2)
  const h = sinLat * sinLat + Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * sinLng * sinLng
  return 2 * R * Math.asin(Math.sqrt(h))
}

/** Same result shape and order as the RPC: within the radius, nearest first. */
export function rankByDistance(pins: MarketPin[], center: Coord, radiusKm: number): FleaMarketNearByView[] {
  return pins
    .map((pin) => ({ ...pin, distanceKm: distanceKm(center, { lat: pin.latitude, lng: pin.longitude }) }))
    .filter((m) => m.distanceKm <= radiusKm)
    .sort((a, b) => a.distanceKm - b.distanceKm)
}

/**
 * Wraps a GeoService so national-radius lookups read the cached list. If the
 * list cannot be loaded the lookup falls back to the RPC, so the map never
 * goes empty because of the cache, and the next lookup tries the list again.
 */
export function withCachedNationalMarkets(
  geo: GeoService,
  load: () => Promise<MarketPin[]>,
): GeoService {
  let pins: Promise<MarketPin[]> | null = null

  return {
    ...geo,
    async nearbyMarkets(center, radiusKm) {
      if (radiusKm < NATIONAL_RADIUS_KM) return geo.nearbyMarkets(center, radiusKm)
      try {
        pins ??= load()
        return rankByDistance(await pins, center, radiusKm)
      } catch {
        pins = null
        return geo.nearbyMarkets(center, radiusKm)
      }
    },
  }
}

/** Browser loader for the cached list. */
export async function fetchMarketPins(): Promise<MarketPin[]> {
  const res = await fetch(MARKET_PINS_PATH)
  if (!res.ok) throw new Error(`${MARKET_PINS_PATH}: ${res.status}`)
  return res.json()
}
