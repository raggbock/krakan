import { describe, it, expect, vi } from 'vitest'
import { loadAllMarketPins } from './market-pins-server'

function row(i: number) {
  return {
    id: `m${i}`,
    name: `Loppis ${i}`,
    description: null,
    city: 'Stad',
    is_permanent: true,
    latitude: 59,
    longitude: 18,
    distance_km: i,
    published_at: null,
    slug: null,
  }
}

/** Fake of supabase.rpc(...).range(from, to) over `total` rows, capped like PostgREST at 1000. */
function fakeSupabase(total: number) {
  const rows = Array.from({ length: total }, (_, i) => row(i))
  const range = vi.fn(async (from: number, to: number) => ({
    data: rows.slice(from, Math.min(to + 1, from + 1000)),
    error: null,
  }))
  const rpc = vi.fn(() => ({ range }))
  return { supabase: { rpc } as never, rpc, range }
}

describe('loadAllMarketPins', () => {
  it('pages past the PostgREST 1000-row cap so no market drops off the map', async () => {
    const { supabase, range } = fakeSupabase(1071)
    const pins = await loadAllMarketPins(supabase)
    expect(pins).toHaveLength(1071)
    expect(range).toHaveBeenCalledWith(0, 999)
    expect(range).toHaveBeenCalledWith(1000, 1999)
  })

  it('asks the RPC for the whole country', async () => {
    const { supabase, rpc } = fakeSupabase(3)
    await loadAllMarketPins(supabase)
    expect(rpc).toHaveBeenCalledWith('nearby_flea_markets', expect.objectContaining({ radius_km: 2000 }))
  })

  it('maps rows to pins without distance, keeping a missing description empty', async () => {
    const { supabase } = fakeSupabase(1)
    const [pin] = await loadAllMarketPins(supabase)
    expect(pin).toEqual({
      id: 'm0', name: 'Loppis 0', description: '', city: 'Stad', isPermanent: true,
      latitude: 59, longitude: 18, publishedAt: null, slug: null,
    })
  })

  it('throws on a database error, so ISR keeps serving the previous list', async () => {
    const rpc = vi.fn(() => ({ range: async () => ({ data: null, error: new Error('timeout') }) }))
    await expect(loadAllMarketPins({ rpc } as never)).rejects.toThrow('timeout')
  })
})
