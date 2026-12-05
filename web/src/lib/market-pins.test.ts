import { describe, it, expect, vi } from 'vitest'
import type { FleaMarketNearByView, GeoService } from '@fyndstigen/shared'
import {
  toPins,
  rankByDistance,
  withCachedNationalMarkets,
  NATIONAL_RADIUS_KM,
  type MarketPin,
} from './market-pins'

function market(id: string, lat: number, lng: number, extra: Partial<FleaMarketNearByView> = {}): FleaMarketNearByView {
  return {
    id,
    name: `Loppis ${id}`,
    description: 'Kort text',
    city: 'Stad',
    isPermanent: true,
    latitude: lat,
    longitude: lng,
    distanceKm: 123,
    publishedAt: null,
    slug: id,
    ...extra,
  }
}

const STOCKHOLM = { lat: 59.33, lng: 18.07 }
const UPPSALA: [number, number] = [59.86, 17.64] // ~64 km från Stockholm
const GOTEBORG: [number, number] = [57.71, 11.97] // ~400 km
const KIRUNA: [number, number] = [67.86, 20.23] // ~960 km

describe('toPins', () => {
  it('drops distanceKm, which only means something relative to the query point', () => {
    const [pin] = toPins([market('a', ...UPPSALA)])
    expect(pin).not.toHaveProperty('distanceKm')
    expect(pin.name).toBe('Loppis a')
  })

  it('cuts long descriptions to what the two-line popup can show', () => {
    const [pin] = toPins([market('a', ...UPPSALA, { description: 'x'.repeat(1000) })])
    expect(pin.description.length).toBeLessThanOrEqual(201)
    expect(pin.description.endsWith('…')).toBe(true)
  })

  it('leaves short descriptions untouched', () => {
    const [pin] = toPins([market('a', ...UPPSALA, { description: 'Öppet lördagar' })])
    expect(pin.description).toBe('Öppet lördagar')
  })
})

describe('rankByDistance', () => {
  const pins: MarketPin[] = toPins([
    market('kiruna', ...KIRUNA),
    market('uppsala', ...UPPSALA),
    market('goteborg', ...GOTEBORG),
  ])

  it('sorts nearest first and fills in distanceKm from the given center', () => {
    const ranked = rankByDistance(pins, STOCKHOLM, 2000)
    expect(ranked.map((m) => m.id)).toEqual(['uppsala', 'goteborg', 'kiruna'])
    expect(ranked[0].distanceKm).toBeGreaterThan(55)
    expect(ranked[0].distanceKm).toBeLessThan(70)
  })

  it('leaves out markets outside the radius', () => {
    expect(rankByDistance(pins, STOCKHOLM, 500).map((m) => m.id)).toEqual(['uppsala', 'goteborg'])
  })
})

describe('withCachedNationalMarkets', () => {
  function fakeGeo(): GeoService {
    return {
      geocode: vi.fn(),
      nearbyMarkets: vi.fn(async () => [market('rpc', ...UPPSALA)]),
      optimizeStops: vi.fn((s) => s),
    } as unknown as GeoService
  }

  it('answers national-radius lookups from the cached list, not Supabase', async () => {
    const geo = fakeGeo()
    const load = vi.fn(async () => toPins([market('cached', ...GOTEBORG)]))
    const wrapped = withCachedNationalMarkets(geo, load)

    const result = await wrapped.nearbyMarkets(STOCKHOLM, 2000)

    expect(result.map((m) => m.id)).toEqual(['cached'])
    expect(load).toHaveBeenCalledOnce()
    expect(geo.nearbyMarkets).not.toHaveBeenCalled()
  })

  it('loads the cached list only once for repeated lookups', async () => {
    const load = vi.fn(async () => toPins([market('cached', ...GOTEBORG)]))
    const wrapped = withCachedNationalMarkets(fakeGeo(), load)
    await wrapped.nearbyMarkets(STOCKHOLM, 2000)
    await wrapped.nearbyMarkets({ lat: 57.7, lng: 12 }, 2000)
    expect(load).toHaveBeenCalledOnce()
  })

  it('keeps small-radius lookups on the RPC', async () => {
    const geo = fakeGeo()
    const load = vi.fn()
    const wrapped = withCachedNationalMarkets(geo, load)
    await wrapped.nearbyMarkets(STOCKHOLM, 50)
    expect(geo.nearbyMarkets).toHaveBeenCalledWith(STOCKHOLM, 50)
    expect(load).not.toHaveBeenCalled()
  })

  it('falls back to the RPC when the cached list cannot be loaded, and retries the list next time', async () => {
    const geo = fakeGeo()
    const load = vi.fn()
      .mockRejectedValueOnce(new Error('503'))
      .mockResolvedValueOnce(toPins([market('cached', ...GOTEBORG)]))
    const wrapped = withCachedNationalMarkets(geo, load)

    expect((await wrapped.nearbyMarkets(STOCKHOLM, NATIONAL_RADIUS_KM)).map((m) => m.id)).toEqual(['rpc'])
    expect((await wrapped.nearbyMarkets(STOCKHOLM, NATIONAL_RADIUS_KM)).map((m) => m.id)).toEqual(['cached'])
  })
})
