#!/usr/bin/env node
/**
 * discover-new-markets.mjs
 *
 * Uses leftover free Google Places quota to find and publish new loppisar.
 *
 *   node scripts/discover-new-markets.mjs --max-detail-calls=N --max-search-calls=N [--target=N] [--dry-run]
 *
 * --max-detail-calls  hard cap on Place Details (Enterprise) calls
 * --max-search-calls  hard cap on Text Search (Pro) calls
 * --target            max markets to insert (default 40); further capped at
 *                     960 - (visible markets with google_place_id)
 * --dry-run           no DB writes. Still makes Google API calls!
 *
 * If the insert cap or detail budget is <= 0, exits before any Text Search.
 * Env: SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, GOOGLE_MAPS_API_KEY.
 */
import { appendFileSync } from 'node:fs'
import { sleep } from './lib/scrape-helpers.mjs'
import {
  MAX_PLACE_MARKETS, insertCap, orderCities, score, comp, prescreen, streetTaken, fixCaps,
  periodsToRules, is24h, category,
} from './lib/places-logic.mjs'

const ARGS = process.argv.slice(2)
const arg = (k) => ARGS.find((a) => a.startsWith(`--${k}=`))?.split('=')[1]
const num = (k, d) => (arg(k) === undefined ? d : Number(arg(k)))
const MAX_DETAIL = num('max-detail-calls', NaN)
const MAX_SEARCH = num('max-search-calls', NaN)
const TARGET = num('target', 40)
const DRY = ARGS.includes('--dry-run')
if ([MAX_DETAIL, MAX_SEARCH, TARGET].some((n) => Number.isNaN(n) || n < 0)) {
  console.error('Usage: --max-detail-calls=N --max-search-calls=N [--target=N] [--dry-run]')
  process.exit(1)
}

const { SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY: KEY, GOOGLE_MAPS_API_KEY: GKEY } = process.env
if (!SUPABASE_URL || !KEY || !GKEY) {
  console.error('Missing SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY or GOOGLE_MAPS_API_KEY in env.')
  process.exit(1)
}
const H = { apikey: KEY, authorization: `Bearer ${KEY}`, 'content-type': 'application/json' }
const ORG = 'f1d57000-1000-4000-8000-000000000001'
const SEARCH_FIELDS = 'places.id,places.displayName,places.location,places.formattedAddress,places.addressComponents,places.types,places.primaryType,places.businessStatus'
const DETAIL_FIELDS = 'id,businessStatus,regularOpeningHours,nationalPhoneNumber,websiteUri'

function summary(md) {
  console.log(md)
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, md + '\n')
}

async function sbGet(path) {
  const all = []
  for (let from = 0; ; from += 1000) {
    const res = await fetch(`${SUPABASE_URL}/rest/v1/${path}`, { headers: { ...H, range: `${from}-${from + 999}`, 'range-unit': 'items' } })
    if (!res.ok) throw new Error(`GET ${path}: ${res.status} ${await res.text()}`)
    const page = await res.json()
    all.push(...page)
    if (page.length < 1000) break
  }
  return all
}

// --- Current state (read-only) ---
const visible = await sbGet('visible_flea_markets?select=id&google_place_id=not.is.null')
const cap = insertCap(TARGET, visible.length)
if (cap <= 0 || MAX_DETAIL <= 0) {
  summary(`### Discover skipped\nVisible markets with place id: ${visible.length} (limit ${MAX_PLACE_MARKETS}), insert cap ${cap}, detail budget ${MAX_DETAIL}. No API calls made.`)
  process.exit(0)
}
// All rows incl. deleted: place ids must never be re-added. Name/street checks use live rows.
const all = await sbGet('flea_markets?select=id,name,city,street,google_place_id,is_deleted')
const usedPids = new Set(all.map((r) => r.google_place_id).filter(Boolean))
const existing = all.filter((r) => !r.is_deleted)
console.log(`Visible with place id: ${visible.length}. Insert cap ${cap}. Detail cap ${MAX_DETAIL}. Search cap ${MAX_SEARCH}.`)

// --- Phase 1: Text Search over cities with the thinnest coverage ---
const cities = orderCities(existing)
const cands = new Map()
let searchCalls = 0, consecutiveFails = 0
for (const city of cities) {
  if (searchCalls >= MAX_SEARCH) { console.log(`Search cap ${MAX_SEARCH} reached.`); break }
  if (consecutiveFails >= 5) { console.log('Aborting search: 5 consecutive failures.'); break }
  const res = await fetch('https://places.googleapis.com/v1/places:searchText', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-goog-api-key': GKEY, 'x-goog-fieldmask': SEARCH_FIELDS },
    body: JSON.stringify({ textQuery: `loppis second hand ${city}`, languageCode: 'sv', regionCode: 'SE', pageSize: 20 }),
  })
  searchCalls++
  if (!res.ok) {
    consecutiveFails++
    console.log(`search failed ${res.status}`)
    await sleep(500)
    continue
  }
  consecutiveFails = 0
  for (const p of (await res.json()).places ?? []) {
    if (usedPids.has(p.id) || cands.has(p.id) || !p.location) continue
    cands.set(p.id, {
      placeId: p.id, name: p.displayName?.text, lat: p.location.latitude, lon: p.location.longitude,
      primaryType: p.primaryType, businessStatus: p.businessStatus, addressComponents: p.addressComponents,
    })
  }
  await sleep(100)
}
console.log(`Text Search: ${searchCalls} calls, ${cands.size} new candidates.`)

// --- Phase 2: rank, then spend detail calls best-first ---
const ranked = [...cands.values()].sort((a, b) => score(b) - score(a))
const picked = []
const rejected = {}
const reject = (why) => { rejected[why] = (rejected[why] ?? 0) + 1 }
let detailCalls = 0
for (const x of ranked) {
  if (picked.length >= cap) break
  if (detailCalls >= MAX_DETAIL) { console.log(`Detail cap ${MAX_DETAIL} reached.`); break }
  const city = comp(x.addressComponents, 'postal_town') ?? comp(x.addressComponents, 'locality')
  const name = fixCaps(x.name)
  const street = fixCaps([comp(x.addressComponents, 'route'), comp(x.addressComponents, 'street_number')].filter(Boolean).join(' ') || null)
  const why = prescreen({ ...x, name }, city, existing, picked)
  if (why) { reject(why); continue }
  if (streetTaken(street, city, existing, picked)) { reject('street+city exists'); continue }

  const res = await fetch(`https://places.googleapis.com/v1/places/${encodeURIComponent(x.placeId)}?languageCode=sv`, {
    headers: { 'x-goog-api-key': GKEY, 'x-goog-fieldmask': DETAIL_FIELDS },
  })
  detailCalls++
  const d = res.ok ? await res.json() : {}
  await sleep(100)
  if (d.businessStatus !== 'OPERATIONAL') { reject(d.businessStatus ?? `http ${res.status}`); continue }
  const rules = periodsToRules(d.regularOpeningHours?.periods)
  if (!rules.length) { reject('no hours'); continue }
  if (is24h(rules)) { reject('24h'); continue }
  picked.push({
    name, street, city, zip_code: comp(x.addressComponents, 'postal_code'),
    region: comp(x.addressComponents, 'administrative_area_level_1'), lat: x.lat, lon: x.lon,
    google_place_id: x.placeId, contact_phone: d.nationalPhoneNumber ?? null, contact_website: d.websiteUri ?? null,
    category: category(name), rules: rules.map((r) => ({ type: 'weekly', ...r })),
  })
}
console.log(`Details: ${detailCalls} calls, ${picked.length} picked.`)

// --- Phase 3: insert ---
let inserted = 0
const failed = []
if (!DRY) {
  for (const p of picked) {
    try {
      // latitude/longitude and slug are generated/trigger-set; never insert them.
      let res = await fetch(`${SUPABASE_URL}/rest/v1/flea_markets`, {
        method: 'POST', headers: { ...H, prefer: 'return=representation' },
        body: JSON.stringify({
          name: p.name, street: p.street, zip_code: p.zip_code, city: p.city, region: p.region, category: p.category,
          location: `SRID=4326;POINT(${p.lon} ${p.lat})`, is_permanent: true, organizer_id: ORG, is_system_owned: true,
          published_at: new Date().toISOString(), status: 'unverified', google_place_id: p.google_place_id,
          contact_phone: p.contact_phone, contact_website: p.contact_website,
        }),
      })
      if (!res.ok) throw new Error(`insert ${res.status} ${await res.text()}`)
      const [row] = await res.json()
      // p_rules as a JSON array, never a JSON string.
      res = await fetch(`${SUPABASE_URL}/rest/v1/rpc/replace_opening_hours_atomic`, {
        method: 'POST', headers: H, body: JSON.stringify({ p_market_id: row.id, p_rules: p.rules }),
      })
      if (!res.ok) throw new Error(`hours ${res.status} ${await res.text()}`)
      inserted++
    } catch (e) {
      failed.push(`${p.name}: ${e.message}`)
    }
  }
}

summary([
  `### Discover new markets${DRY ? ' (dry run: no DB writes, Google calls were still made)' : ''}`,
  `- Visible with place id before: ${visible.length} (limit ${MAX_PLACE_MARKETS}); insert cap ${cap}`,
  `- Text Search calls: ${searchCalls}/${MAX_SEARCH}; candidates ${cands.size}`,
  `- Place Details calls: ${detailCalls}/${MAX_DETAIL}`,
  `- Qualified: ${picked.length}; ${DRY ? 'would insert' : 'inserted'}: ${DRY ? picked.length : inserted}; failed: ${failed.length}`,
  `- Rejections: ${Object.entries(rejected).map(([k, v]) => `${k} ${v}`).join(', ') || 'none'}`,
].join('\n'))
if (failed.length) {
  console.error(failed.slice(0, 20).join('\n'))
  process.exit(1)
}
