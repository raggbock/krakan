#!/usr/bin/env node
/**
 * apply-visible-hours.mjs
 *
 * Applies scripts/verify-hours-visible-report.json (from
 * `verify-opening-hours.mjs --scope=visible`) to the database.
 *
 *  - DIFFERS / NO_HOURS_STORED with Google hours -> replace_opening_hours_atomic
 *  - PLACE_GONE with CLOSED_PERMANENTLY / NOT_FOUND -> status = 'closed'
 *  - CLOSED_TEMPORARILY, NO_HOURS_AT_GOOGLE, ERROR, MATCH -> untouched
 *
 * Only rows with is_system_owned = true are touched (owner-managed markets
 * keep their own hours). Safety abort: if closures > 10% or errors > 20% of
 * the report, nothing is written and the script exits 1.
 *
 * Usage: node scripts/apply-visible-hours.mjs [--dry-run] [report.json]
 * Env: SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY. Makes no Google calls.
 */
import { readFileSync, appendFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { decideAction, safetyCheck } from './lib/places-logic.mjs'

const ARGS = process.argv.slice(2)
const DRY = ARGS.includes('--dry-run')
const here = dirname(fileURLToPath(import.meta.url))
const reportPath = ARGS.find((a) => !a.startsWith('--')) ?? join(here, 'verify-hours-visible-report.json')

const { SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY: KEY } = process.env
if (!SUPABASE_URL || !KEY) {
  console.error('Missing SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY in env.')
  process.exit(1)
}
const headers = { apikey: KEY, authorization: `Bearer ${KEY}`, 'content-type': 'application/json' }

function summary(md) {
  console.log(md)
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, md + '\n')
}

const report = JSON.parse(readFileSync(reportPath, 'utf8'))
const safety = safetyCheck(report)
if (!safety.ok) {
  summary(`### Apply ABORTED\nNothing written: ${safety.problems.join('; ')}. Looks like an API problem, not real closures.`)
  process.exit(1)
}

// Only system-owned rows may be touched.
const systemOwned = new Set()
for (let from = 0; ; from += 1000) {
  const res = await fetch(`${SUPABASE_URL}/rest/v1/flea_markets?select=id&is_system_owned=eq.true`, {
    headers: { ...headers, range: `${from}-${from + 999}`, 'range-unit': 'items' },
  })
  if (!res.ok) throw new Error(`system-owned fetch: ${res.status} ${await res.text()}`)
  const page = await res.json()
  for (const r of page) systemOwned.add(r.id)
  if (page.length < 1000) break
}

let hours = 0, closed = 0, skippedOwner = 0
const failed = []
for (const x of report) {
  const d = decideAction(x)
  if (d.action === 'skip') continue
  if (!systemOwned.has(x.id)) { skippedOwner++; continue }
  if (DRY) { d.action === 'hours' ? hours++ : closed++; continue }
  try {
    const now = new Date().toISOString()
    if (d.action === 'hours') {
      // p_rules is a JSON array, never a JSON string (22023 otherwise).
      let res = await fetch(`${SUPABASE_URL}/rest/v1/rpc/replace_opening_hours_atomic`, {
        method: 'POST', headers, body: JSON.stringify({ p_market_id: x.id, p_rules: d.rules }),
      })
      if (!res.ok) throw new Error(`rpc ${res.status} ${await res.text()}`)
      res = await fetch(`${SUPABASE_URL}/rest/v1/flea_markets?id=eq.${x.id}`, {
        method: 'PATCH', headers, body: JSON.stringify({ updated_at: now }),
      })
      if (!res.ok) throw new Error(`patch ${res.status} ${await res.text()}`)
      hours++
    } else {
      const res = await fetch(`${SUPABASE_URL}/rest/v1/flea_markets?id=eq.${x.id}`, {
        method: 'PATCH', headers, body: JSON.stringify({ status: 'closed', updated_at: now }),
      })
      if (!res.ok) throw new Error(`close ${res.status} ${await res.text()}`)
      closed++
    }
  } catch (err) {
    failed.push(`${x.slug}: ${err.message}`)
  }
}

const counts = {}
for (const x of report) counts[x.bucket] = (counts[x.bucket] ?? 0) + 1
summary([
  `### Apply hours${DRY ? ' (dry run, nothing written)' : ''}`,
  `- Report entries: ${report.length} (${Object.entries(counts).map(([k, v]) => `${k} ${v}`).join(', ')})`,
  `- Hours ${DRY ? 'to update' : 'updated'}: ${hours}`,
  `- Markets ${DRY ? 'to close' : 'closed'}: ${closed}`,
  `- Skipped (not system-owned): ${skippedOwner}`,
  `- Failed: ${failed.length}`,
].join('\n'))
if (failed.length) {
  console.error(failed.slice(0, 20).join('\n'))
  process.exit(1)
}
