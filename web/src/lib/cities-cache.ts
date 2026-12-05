import { unstable_cache } from 'next/cache'
import { createSupabaseServerData } from '@fyndstigen/shared'
import { createSupabaseAnonClient } from '@/lib/supabase/anon'

/**
 * Cities with published markets, cached for an hour across requests.
 *
 * listCitiesWithMarkets pages through every visible market (~70 kB from
 * Supabase per call) and counts them per city. The root layout calls it for
 * the footer, so without this every dynamically rendered page paid that
 * egress again. Now Supabase sends the list about once an hour.
 */
export const getCitiesWithMarkets = unstable_cache(
  async () => createSupabaseServerData(createSupabaseAnonClient()).listCitiesWithMarkets(),
  ['cities-with-markets'],
  { revalidate: 3600 },
)
