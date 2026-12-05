import { createSupabaseAnonClient } from '@/lib/supabase/anon'
import { loadAllMarketPins } from '@/lib/market-pins-server'

// Every published market, for the map and the route builder. Rendered once an
// hour into the ISR cache, so Supabase sends the list ~24 times a day instead
// of once per map view. See web/src/lib/market-pins.ts.
export const revalidate = 3600

export async function GET() {
  return Response.json(await loadAllMarketPins(createSupabaseAnonClient()))
}
