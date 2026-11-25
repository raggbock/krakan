import { test } from 'node:test'
import assert from 'node:assert/strict'
import * as L from './places-logic.mjs'

test('periodsToRules truncates midnight spans and skips malformed', () => {
  const r = L.periodsToRules([
    { open: { day: 6, hour: 10, minute: 0 }, close: { day: 6, hour: 14, minute: 30 } },
    { open: { day: 5, hour: 20 }, close: { day: 6, hour: 2 } },
    { open: { day: 1, hour: 9 } },
  ])
  assert.deepEqual(r, [
    { day_of_week: 6, open_time: '10:00', close_time: '14:30' },
    { day_of_week: 5, open_time: '20:00', close_time: '23:59' },
  ])
})

test('toWeeklyRules returns an array of objects, not a string', () => {
  const r = L.toWeeklyRules([{ day_of_week: 0, open_time: '10:00', close_time: '16:00' }])
  assert.ok(Array.isArray(r))
  assert.equal(r[0].type, 'weekly')
})

test('decideAction', () => {
  const g = [{ day_of_week: 1, open_time: '10:00', close_time: '12:00' }]
  assert.equal(L.decideAction({ bucket: 'DIFFERS', google: g }).action, 'hours')
  assert.equal(L.decideAction({ bucket: 'NO_HOURS_STORED', google: g }).action, 'hours')
  assert.equal(L.decideAction({ bucket: 'NO_HOURS_STORED', google: null }).action, 'skip')
  assert.equal(L.decideAction({ bucket: 'PLACE_GONE', businessStatus: 'CLOSED_PERMANENTLY' }).action, 'close')
  assert.equal(L.decideAction({ bucket: 'PLACE_GONE', businessStatus: 'NOT_FOUND' }).action, 'close')
  assert.equal(L.decideAction({ bucket: 'PLACE_GONE', businessStatus: 'CLOSED_TEMPORARILY' }).action, 'skip')
  assert.equal(L.decideAction({ bucket: 'ERROR' }).action, 'skip')
  assert.equal(L.decideAction({ bucket: 'NO_HOURS_AT_GOOGLE' }).action, 'skip')
  assert.equal(L.decideAction({ bucket: 'MATCH' }).action, 'skip')
})

test('safetyCheck thresholds', () => {
  const mk = (n, bucket, extra = {}) => Array.from({ length: n }, () => ({ bucket, ...extra }))
  const gone = { businessStatus: 'NOT_FOUND' }
  assert.ok(L.safetyCheck([...mk(90, 'MATCH'), ...mk(10, 'PLACE_GONE', gone)]).ok) // exactly 10%
  assert.ok(!L.safetyCheck([...mk(89, 'MATCH'), ...mk(11, 'PLACE_GONE', gone)]).ok)
  assert.ok(L.safetyCheck([...mk(80, 'MATCH'), ...mk(20, 'ERROR')]).ok) // exactly 20%
  assert.ok(!L.safetyCheck([...mk(79, 'MATCH'), ...mk(21, 'ERROR')]).ok)
  assert.ok(L.safetyCheck([]).ok)
})

test('budget arithmetic', () => {
  assert.equal(L.discoverDetailBudget(930), 35)
  assert.equal(L.discoverDetailBudget(200), 765)
  assert.equal(L.discoverDetailBudget(970), 0)
  assert.equal(L.discoverDetailBudget(2000), 0)
  assert.equal(L.insertCap(50, 900), 50)
  assert.equal(L.insertCap(50, 940), 20)
  assert.equal(L.insertCap(50, 960), 0)
  assert.equal(L.insertCap(50, 1000), 0)
})

test('nameSimilar', () => {
  assert.ok(L.nameSimilar('Röda Korsets Second Hand', 'Röda Korset Loppis'))
  assert.ok(!L.nameSimilar('Kvarnens Loppis', 'Stadsmissionen Second Hand'))
  assert.ok(!L.nameSimilar('Loppis', 'Loppis'))
})

test('name gates', () => {
  for (const n of ['Loppis', 'LOPPMARKNAD', 'Second Hand', 'Secondhand', 'second-hand']) assert.ok(L.isGenericName(n), n)
  assert.ok(!L.isGenericName('Kvarnens Loppis'))
  assert.ok(L.isPopupName('Pop-up Loppis'))
  assert.ok(L.isPopupName('Popup loppis'))
  assert.ok(L.isPopupName('Baklucke Loppis'))
  assert.ok(!L.isPopupName('Kvarnens Loppis'))
})

test('is24h', () => {
  assert.ok(L.is24h([{ day_of_week: 1, open_time: '00:00', close_time: '23:59' }]))
  assert.ok(!L.is24h([{ day_of_week: 1, open_time: '10:00', close_time: '23:59' }]))
})

test('fixCaps only touches ALL CAPS', () => {
  assert.equal(L.fixCaps('STORGATAN 12'), 'Storgatan 12')
  assert.equal(L.fixCaps('ÖSTRA VÄGEN'), 'Östra Vägen')
  assert.equal(L.fixCaps('Storgatan 12'), 'Storgatan 12')
  assert.equal(L.fixCaps('SÖDRA-GATAN'), 'Södra-Gatan')
  assert.equal(L.fixCaps('12'), '12')
  assert.equal(L.fixCaps(null), null)
})

test('score prefers loppis names and flea_market type', () => {
  assert.ok(L.score({ name: 'Anna Loppis', primaryType: 'flea_market' }) > L.score({ name: 'Anna', primaryType: 'thrift_store' }))
  assert.equal(L.score({ name: 'Foo', primaryType: 'store' }), 0)
})

test('orderCities fewest first, deduped', () => {
  const rows = [{ city: 'A' }, { city: 'A' }, { city: 'B' }, { city: 'b ' }, { city: 'C' }, { city: 'C' }, { city: 'C' }]
  assert.deepEqual(L.orderCities(rows), ['B', 'A', 'C'])
})

test('prescreen and streetTaken', () => {
  const ex = [{ name: 'Kvarnens Loppis', city: 'Tranås', street: 'Storgatan 1' }]
  assert.equal(L.prescreen({ name: 'Kvarnen Second Hand' }, 'Tranås', ex, []), 'name+city exists')
  assert.equal(L.prescreen({ name: 'Kvarnen Second Hand' }, 'Linköping', ex, []), null)
  assert.equal(L.prescreen({ name: 'Loppis' }, 'X', ex, []), 'generic name')
  assert.equal(L.prescreen({ name: 'Foo', businessStatus: 'CLOSED_PERMANENTLY' }, 'X', ex, []), 'CLOSED_PERMANENTLY')
  assert.equal(L.prescreen({ name: 'Zeta' }, null, ex, []), 'no city')
  assert.ok(L.streetTaken('STORGATAN 1', 'tranås', ex, []))
  assert.ok(L.streetTaken('Ringvägen 2', 'Tranås', ex, [{ street: 'Ringvägen 2', city: 'Tranås' }]))
  assert.ok(!L.streetTaken(null, 'Tranås', ex, []))
})

test('category', () => {
  assert.equal(L.category('Röda Korset Second Hand'), 'Kyrklig-bistånd')
  assert.equal(L.category('Retro Loppis'), 'Antik-retro')
  assert.equal(L.category('Anna Loppis'), 'Privat')
})
