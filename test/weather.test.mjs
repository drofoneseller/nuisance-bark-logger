import test from 'node:test'
import assert from 'node:assert/strict'
import { dayWeather, parseWeather, storeWeather, updateWeather, weatherPlace } from '../src/daemon/weather.mjs'
import { historyFor } from '../src/ui/history.mjs'
import { parseConfig } from '../src/core/config.mjs'
import { tmpHome } from './helpers/tmp.mjs'
import { addDevice, addEpisode } from './helpers/episodes.mjs'

const HOUR = 3_600_000
const answer = (fromMs, hours, f) => { const h = { time: [], temperature_2m: [], precipitation: [], cloud_cover: [], wind_speed_10m: [], weather_code: [] }; for (let i = 0; i < hours; i++) { const v = f(i); h.time.push((fromMs + i * HOUR) / 1000); h.temperature_2m.push(v.t); h.precipitation.push(v.p ?? 0); h.cloud_cover.push(v.c ?? 0); h.wind_speed_10m.push(v.w ?? 5); h.weather_code.push(v.code ?? 0) } return { hourly: h } }

test('weather: off by default, needs a location, sends only a rounded location, keeps past hours only', async () => {
  const t = tmpHome()
  try {
    const now = Date.UTC(2026, 10, 12, 20, 30, 0), from = Date.UTC(2026, 10, 10, 0, 0, 0)
    let asked = null
    const fetchImpl = async (u) => { asked = new URL(u); return { ok: true, json: async () => answer(from, 96, (i) => ({ t: i })) } }
    assert.deepEqual(await updateWeather({ db: t.db, cfg: parseConfig({}), now, fetchImpl }), { enabled: false, stored: 0 }); assert.equal(asked, null)
    assert.equal((await updateWeather({ db: t.db, cfg: parseConfig({ weather: { enabled: true } }), now, fetchImpl })).reason, 'no_location'); assert.equal(asked, null)
    const cfg = parseConfig({ weather: { enabled: true }, location: { lat: 39.73921, lon: -104.99034 } })
    assert.deepEqual(weatherPlace(cfg), { lat: 39.74, lon: -104.99 })
    const r = await updateWeather({ db: t.db, cfg, now, fetchImpl })
    assert.equal(asked.searchParams.get('latitude'), '39.74'); assert.equal(asked.searchParams.get('longitude'), '-104.99')
    assert.equal(r.stored, 69)   // hours starting at or before 20:30 on the third day
    assert.equal(t.db.prepare('SELECT MAX(hour_ms) m FROM weather_hours').get().m, Date.UTC(2026, 10, 12, 20, 0, 0))
    // a second fetch replaces values instead of adding rows
    await updateWeather({ db: t.db, cfg, now, fetchImpl: async () => ({ ok: true, json: async () => answer(from, 96, () => ({ t: -3 })) }) })
    assert.equal(t.db.prepare('SELECT COUNT(*) n FROM weather_hours').get().n, 69); assert.equal(t.db.prepare('SELECT MAX(temp_c) m FROM weather_hours').get().m, -3)
    await assert.rejects(updateWeather({ db: t.db, cfg, now, fetchImpl: async () => ({ ok: false, status: 503 }) }), /503/)
    assert.throws(() => parseWeather({}), /no hourly data/)
    assert.equal(storeWeather(t.db, [{ hour_ms: from, temp_c: null }], now), 0)
  } finally { t.cleanup() }
})

test('weather: the day line uses daylight hours for the sky and the whole day for the rest', () => {
  const a = Date.UTC(2026, 10, 11, 7, 0, 0), b = a + 24 * HOUR   // a Denver day in winter time
  const rows = (f) => Array.from({ length: 24 }, (_, i) => ({ hour_ms: a + i * HOUR, temp_c: i, precip_mm: 0, cloud_pct: 0, wind_kmh: 10, code: 0, ...f(i) }))
  const light = [a + 7 * HOUR, a + 17 * HOUR]
  const clear = dayWeather(rows((i) => ({ cloud_pct: i < 7 || i >= 17 ? 100 : 10 })), a, b, light)
  assert.equal(clear.sky, 'Clear'); assert.equal(clear.high_c, 23); assert.equal(clear.low_c, 0); assert.equal(clear.wind_max_kmh, 10); assert.equal(clear.precip_mm, 0)
  assert.equal(dayWeather(rows(() => ({ cloud_pct: 95 })), a, b, light).sky, 'Overcast')
  assert.equal(dayWeather(rows((i) => (i === 3 ? { precip_mm: 2, code: 63 } : {})), a, b, light).sky, 'Rain')
  assert.equal(dayWeather(rows((i) => (i === 3 ? { precip_mm: 2, code: 73 } : {})), a, b, light).sky, 'Snow')
  assert.equal(dayWeather([], a, b, light), null)
})

test('history: each day carries its weather, episodes their temperature, and days are compared by sky', () => {
  const t = tmpHome()
  try {
    const dev = addDevice(t.db)
    const cfg = parseConfig({ timezone: 'America/Denver', location: { lat: 39.7392, lon: -104.9903 }, weather: { enabled: true, units: 'us' } })
    const d1 = Date.UTC(2026, 10, 10, 7, 0, 0), now = Date.UTC(2026, 10, 12, 20, 0, 0)
    t.db.prepare("INSERT INTO coverage_spans (device_id, start_ms, end_ms, state) VALUES (?, ?, ?, 'listening')").run(dev.id, d1, now)
    storeWeather(t.db, parseWeather(answer(d1, 72, (i) => ({ t: 5, c: i < 24 ? 5 : 95 }))), now)
    const noon1 = d1 + 12 * HOUR, noon2 = noon1 + 24 * HOUR
    addEpisode(t.db, { deviceId: dev.id, start: noon1, end: noon1 + 120_000, status: 'confirmed' })
    addEpisode(t.db, { deviceId: dev.id, start: noon2, end: noon2 + 30_000, status: 'confirmed' })
    const h = historyFor({ db: t.db, cfg, now, days: 30 })
    assert.equal(h.units, 'us'); assert.equal(h.weather_on, true)
    assert.deepEqual(h.days.map((d) => d.weather?.sky), ['Overcast', 'Overcast', 'Clear'])
    assert.equal(h.days[2].episodes[0].temp_c, 5)
    assert.deepEqual(h.by_weather.map((g) => [g.sky, g.days, g.avg_active_ms]), [['Clear', 1, 120_000], ['Overcast', 1, 30_000]])   // today is partial and left out
    const off = historyFor({ db: t.db, cfg: parseConfig({ timezone: 'America/Denver' }), now })
    assert.equal(off.weather_on, false); assert.equal(off.units, 'metric')
  } finally { t.cleanup() }
})
