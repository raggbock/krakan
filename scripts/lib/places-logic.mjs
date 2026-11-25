// Pure logic for the monthly Google Places job (verify -> apply -> discover).
// No I/O here so it can be unit-tested with node:test.

export const DETAIL_BUDGET = 970 // Place Details (Enterprise) calls per run, verify + discover
export const SEARCH_BUDGET = 700 // Text Search calls per run
export const MAX_PLACE_MARKETS = 960 // visible markets with google_place_id, keeps next month's verify free
export const DETAIL_SAFETY_MARGIN = 5

export const norm = (s) =>
  (s ?? '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9 ]/g, ' ').replace(/\s+/g, ' ').trim()

const STOP = new Set(['loppis', 'second', 'hand', 'secondhand', 'butik', 'och', 'the', 'ab', 'antik', 'pa', 'loppmarknad', 'retro', 'shop', 'store'])
const toks = (s) => norm(s).split(' ').filter((t) => t.length > 2 && !STOP.has(t))

/** Token-prefix similarity: true if any distinctive token of a prefix-matches one of b. */
export function nameSimilar(a, b) {
  const ta = toks(a), tb = toks(b)
  return ta.some((t) => tb.some((u) => u.startsWith(t) || t.startsWith(u)))
}

const fmtHM = (h, m) => `${String(h ?? 0).padStart(2, '0')}:${String(m ?? 0).padStart(2, '0')}`

/** Google periods -> [{day_of_week, open_time, close_time}] (0 = Sunday). Midnight-spanning is cut at 23:59. */
export function periodsToRules(periods) {
  const out = []
  for (const p of periods ?? []) {
    if (!p.open || !p.close || p.open.day == null || p.close.day == null) continue
    out.push({
      day_of_week: p.open.day,
      open_time: fmtHM(p.open.hour, p.open.minute),
      close_time: p.open.day !== p.close.day ? '23:59' : fmtHM(p.close.hour, p.close.minute),
    })
  }
  return out
}

/** Rows for replace_opening_hours_atomic. Must be sent as a JSON array, never a stringified one. */
export const toWeeklyRules = (google) => (google ?? []).map((g) => ({ type: 'weekly', ...g }))

/**
 * Decide what apply does with one report entry. Returns
 * { action: 'hours', rules } | { action: 'close' } | { action: 'skip' }.
 */
export function decideAction(entry) {
  if ((entry.bucket === 'DIFFERS' || entry.bucket === 'NO_HOURS_STORED') && entry.google?.length) {
    return { action: 'hours', rules: toWeeklyRules(entry.google) }
  }
  if (entry.bucket === 'PLACE_GONE' && ['CLOSED_PERMANENTLY', 'NOT_FOUND'].includes(entry.businessStatus)) {
    return { action: 'close' }
  }
  return { action: 'skip' }
}

/** Safety check: closures > 10% or errors > 20% of the report means the API is broken, not the markets. */
export function safetyCheck(report) {
  const n = report.length
  const closures = report.filter((x) => decideAction(x).action === 'close').length
  const errors = report.filter((x) => x.bucket === 'ERROR').length
  const problems = []
  if (n > 0 && closures / n > 0.1) problems.push(`closures ${closures}/${n} exceed 10%`)
  if (n > 0 && errors / n > 0.2) problems.push(`errors ${errors}/${n} exceed 20%`)
  return { ok: problems.length === 0, closures, errors, total: n, problems }
}

/** Detail calls left for discovery: budget - verify calls - margin, floored at 0. */
export function discoverDetailBudget(verifyCalls, total = DETAIL_BUDGET, margin = DETAIL_SAFETY_MARGIN) {
  return Math.max(0, total - Number(verifyCalls || 0) - margin)
}

/** Max inserts: min(target, 960 - current visible markets with place id), floored at 0. */
export function insertCap(target, currentPlaceMarkets, max = MAX_PLACE_MARKETS) {
  return Math.max(0, Math.min(target, max - currentPlaceMarkets))
}

export function isGenericName(name) {
  return ['loppis', 'loppmarknad', 'second hand', 'secondhand'].includes(norm(name))
}
export const isPopupName = (name) => /pop ?up|baklucke/.test(norm(name))
export const is24h = (rules) => rules.some((r) => r.open_time === '00:00' && r.close_time === '23:59')

/** Title-case only when the value is ALL CAPS (has letters, no lowercase). */
export function fixCaps(s) {
  if (!s || !/[A-ZÅÄÖ]/.test(s) || /[a-zåäö]/.test(s)) return s
  return s.toLowerCase().replace(/(^|[\s\-/('])(\p{L})/gu, (_, p, c) => p + c.toUpperCase())
}

export const streetKey = (street, city) => (street && city ? `${norm(street)}|${norm(city)}` : null)

export function category(name) {
  const n = norm(name)
  if (/roda korset|erikshjalpen|myrorna|stadsmission|pmu|kyrk|hela manniskan|emmaus|fralsning|varldens barn|lions|rotary|human bridge|bistand/.test(n)) return 'Kyrklig-bistånd'
  if (/antik|retro|kuriosa|vintage|nostalgi/.test(n)) return 'Antik-retro'
  return 'Privat'
}

/** Higher = spend a detail call on it first. */
export function score(x) {
  return (/loppis|loppmarknad/.test(norm(x.name)) ? 2 : 0)
    + (x.primaryType === 'flea_market' ? 2 : x.primaryType === 'thrift_store' ? 1 : 0)
}

export const comp = (cs, t) => (cs ?? []).find((c) => c.types?.includes(t))?.longText ?? null

/** Cities ordered fewest-existing-markets first, de-duplicated by normalized name. */
export function orderCities(rows) {
  const count = new Map()
  for (const r of rows) if (r.city) { const k = r.city.trim(); count.set(k, (count.get(k) ?? 0) + 1) }
  const seen = new Set(), out = []
  for (const [c] of [...count].sort((a, b) => a[1] - b[1])) {
    const k = norm(c)
    if (!seen.has(k)) { seen.add(k); out.push(c) }
  }
  return out
}

/**
 * Cheap pre-detail screen (no API cost). `existing` = non-deleted markets
 * {name, city}; `picked` = batch so far. Returns a rejection reason or null.
 */
export function prescreen(cand, city, existing, picked) {
  if (!city) return 'no city'
  if (cand.businessStatus && cand.businessStatus !== 'OPERATIONAL') return cand.businessStatus
  if (isGenericName(cand.name)) return 'generic name'
  if (isPopupName(cand.name)) return 'pop-up'
  if (existing.some((e) => norm(e.city) === norm(city) && nameSimilar(e.name, cand.name))) return 'name+city exists'
  if (picked.some((p) => norm(p.city) === norm(city) && nameSimilar(p.name, cand.name))) return 'dup in batch'
  return null
}

/** Street+city dedupe against existing markets and the batch. */
export function streetTaken(street, city, existing, picked) {
  const k = streetKey(street, city)
  if (!k) return false
  return existing.some((e) => streetKey(e.street, e.city) === k) || picked.some((p) => streetKey(p.street, p.city) === k)
}
