import { describe, it, expect, vi } from 'vitest'

const unstableCache = vi.fn((fn: () => unknown, _key: string[], _opts: { revalidate: number }) => fn)
vi.mock('next/cache', () => ({ unstable_cache: unstableCache }))

const listCitiesWithMarkets = vi.fn(async () => [
  { city: 'Örebro', marketCount: 12, latestUpdate: '2026-12-01', rawLabels: ['Örebro'] },
])
vi.mock('@fyndstigen/shared', () => ({
  createSupabaseServerData: () => ({ listCitiesWithMarkets }),
}))
vi.mock('@/lib/supabase/anon', () => ({ createSupabaseAnonClient: () => ({}) }))

describe('getCitiesWithMarkets', () => {
  it('is cached across requests for an hour, so pages do not refetch every market row', async () => {
    const { getCitiesWithMarkets } = await import('./cities-cache')
    expect(unstableCache).toHaveBeenCalledOnce()
    const [, key, opts] = unstableCache.mock.calls[0]
    expect(key).toEqual(['cities-with-markets'])
    expect(opts).toEqual({ revalidate: 3600 })

    expect(await getCitiesWithMarkets()).toEqual([
      { city: 'Örebro', marketCount: 12, latestUpdate: '2026-12-01', rawLabels: ['Örebro'] },
    ])
  })
})
