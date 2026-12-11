import test from 'node:test'
import assert from 'node:assert/strict'
import { sunTimes } from '../src/core/sun.mjs'
import { historyFor } from '../src/ui/history.mjs'
import { parseConfig } from '../src/core/config.mjs'
import { tmpHome } from './helpers/tmp.mjs'
import { addDevice, addEpisode } from './helpers/episodes.mjs'

const hm = (ms, tz) => new Date(ms).toLocaleTimeString('en-GB', { timeZone: tz, hour: '2-digit', minute: '2-digit' })
const mins = (s) => { const [h, m] = s.split(':').map(Number); return h * 60 + m }

test('sun times are within a few minutes of published values, and null where the sun does not rise', () => {
  // Denver, summer solstice 2026: sunrise about 05:32, sunset about 20:31 (MDT)
  const d = sunTimes('2026-06-21', 39.7392, -104.9903)
  assert.ok(Math.abs(mins(hm(d.sunrise_ms, 'America/Denver')) - mins('05:32')) <= 4, hm(d.sunrise_ms, 'America/Denver'))
  assert.ok(Math.abs(mins(hm(d.sunset_ms, 'America/Denver')) - mins('20:31')) <= 4, hm(d.sunset_ms, 'America/Denver'))
  // London, winter solstice 2026: about 08:04 and 15:53 (GMT)
  const l = sunTimes('2026-12-21', 51.5074, -0.1278)
  assert.ok(Math.abs(mins(hm(l.sunrise_ms, 'Europe/London')) - mins('08:04')) <= 4, hm(l.sunrise_ms, 'Europe/London'))
  assert.ok(Math.abs(mins(hm(l.sunset_ms, 'Europe/London')) - mins('15:53')) <= 4, hm(l.sunset_ms, 'Europe/London'))
  // Sydney (southern hemisphere, east longitude), 21 Dec 2026: about 05:41 and 20:05 (AEDT)
  const s = sunTimes('2026-12-21', -33.8688, 151.2093)
  assert.ok(Math.abs(mins(hm(s.sunrise_ms, 'Australia/Sydney')) - mins('05:41')) <= 4, hm(s.sunrise_ms, 'Australia/Sydney'))
  assert.ok(Math.abs(mins(hm(s.sunset_ms, 'Australia/Sydney')) - mins('20:05')) <= 4, hm(s.sunset_ms, 'Australia/Sydney'))
  const polar = sunTimes('2026-12-21', 78.22, 15.65)
  assert.equal(polar.sunrise_ms, null); assert.equal(polar.sunset_ms, null)
})

test('history: days newest first, confirmed counted, pending listed but not counted, rejected left out, daylight split', () => {
  const t = tmpHome()
  try {
    const dev = addDevice(t.db)
    const cfg = parseConfig({ timezone: 'America/Denver', location: { lat: 39.7392, lon: -104.9903 } })
    const noon = Date.UTC(2026, 10, 11, 19, 0, 0)        // 12:00 MST on 11 Nov
    const night = Date.UTC(2026, 10, 12, 5, 0, 0)        // 22:00 MST on 11 Nov
    const a = addEpisode(t.db, { deviceId: dev.id, start: noon, end: noon + 60_000, status: 'confirmed' })
    const b = addEpisode(t.db, { deviceId: dev.id, start: night, end: night + 30_000, status: 'confirmed' })
    const p = addEpisode(t.db, { deviceId: dev.id, start: noon + 3_600_000, end: noon + 3_610_000 })
    addEpisode(t.db, { deviceId: dev.id, start: noon + 7_200_000, end: noon + 7_210_000, status: 'rejected' })
    t.db.prepare("INSERT INTO reviews (episode_id, decision, reviewer, decided_ms, played_json, played_s, ui_version, snapshot_json) VALUES (?, 'confirm', 'rule', 1, '[]', 0, '1', '{}')").run(b)
    const h = historyFor({ db: t.db, cfg, now: Date.UTC(2026, 10, 12, 20, 0, 0), days: 30 })
    assert.equal(h.has_location, true); assert.deepEqual(h.days.map((d) => d.day), ['2026-11-12', '2026-11-11'])
    const d = h.days[1]
    assert.deepEqual(d.episodes.map((e) => e.id), [a, p, b])
    assert.equal(d.totals.episodes, 2); assert.equal(d.totals.active_ms, 90_000); assert.equal(d.totals.not_counted, 1)
    assert.equal(d.totals.daylight_ms, 60_000); assert.equal(d.totals.dark_ms, 30_000)
    assert.equal(d.episodes[2].by_rule, true); assert.equal(d.episodes[0].by_rule, false)
    assert.ok(d.sunrise_ms > d.start_ms && d.sunset_ms < d.end_ms && d.sunrise_ms < d.sunset_ms)
    assert.equal(h.days[0].totals.episodes, 0); assert.equal(h.days[0].partial, true)
    // without a location there are no sun times and no daylight split
    const n = historyFor({ db: t.db, cfg: parseConfig({ timezone: 'America/Denver' }), now: Date.UTC(2026, 10, 12, 20, 0, 0) })
    assert.equal(n.has_location, false); assert.equal(n.days[1].sunrise_ms, null); assert.equal(n.days[1].totals.daylight_ms, null)
  } finally { t.cleanup() }
})
