// Hourly weather for the History view, off unless weather.enabled is set. Once an hour the daemon asks the public
// Open-Meteo service (no account, no key) for the past hours at the configured location and keeps them in
// weather_hours. The only thing sent is the location rounded to two decimals (about a kilometre). The values are
// the service's weather model for the area, not measurements at the microphone: an aid for reading the log,
// never evidence, and never in the report.
const ENDPOINT = 'https://api.open-meteo.com/v1/forecast'
const DAY = 86_400_000, HOUR = 3_600_000

export function weatherPlace(cfg) {
  if (cfg.location?.lat == null || cfg.location?.lon == null) return null
  const lat = Number(cfg.location.lat), lon = Number(cfg.location.lon)
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) return null
  return { lat: Math.round(lat * 100) / 100, lon: Math.round(lon * 100) / 100 }
}

const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null)

export function parseWeather(j) {
  const h = j?.hourly
  if (!h || !Array.isArray(h.time)) throw new Error('weather service sent no hourly data')
  return h.time.map((t, i) => ({ hour_ms: t * 1000, temp_c: num(h.temperature_2m?.[i]), precip_mm: num(h.precipitation?.[i]), cloud_pct: num(h.cloud_cover?.[i]), wind_kmh: num(h.wind_speed_10m?.[i]), code: num(h.weather_code?.[i]) }))
}

export async function fetchWeather({ lat, lon, pastDays = 3, fetchImpl = fetch, timeoutMs = 20_000 }) {
  const u = new URL(ENDPOINT)
  for (const [k, v] of Object.entries({ latitude: lat, longitude: lon, hourly: 'temperature_2m,precipitation,cloud_cover,wind_speed_10m,weather_code', past_days: pastDays, forecast_days: 1, timeformat: 'unixtime', timezone: 'UTC' })) u.searchParams.set(k, String(v))
  const r = await fetchImpl(u, { signal: AbortSignal.timeout(timeoutMs) })
  if (!r.ok) throw new Error(`weather service answered ${r.status}`)
  return parseWeather(await r.json())
}

// Only hours that have already started are kept: the rest of the answer is a forecast.
export function storeWeather(db, rows, now = Date.now(), source = 'open-meteo') {
  const put = db.prepare(`INSERT INTO weather_hours (hour_ms, temp_c, precip_mm, cloud_pct, wind_kmh, code, source, fetched_ms) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(hour_ms) DO UPDATE SET temp_c = excluded.temp_c, precip_mm = excluded.precip_mm, cloud_pct = excluded.cloud_pct, wind_kmh = excluded.wind_kmh, code = excluded.code, source = excluded.source, fetched_ms = excluded.fetched_ms`)
  let n = 0
  for (const r of rows) { if (r.hour_ms > now || r.temp_c == null) continue; put.run(r.hour_ms, r.temp_c, r.precip_mm, r.cloud_pct, r.wind_kmh, r.code, source, now); n++ }
  return n
}

export async function updateWeather({ db, cfg, now = Date.now(), fetchImpl = fetch }) {
  if (!cfg.weather?.enabled) return { enabled: false, stored: 0 }
  const place = weatherPlace(cfg)
  if (!place) return { enabled: true, stored: 0, reason: 'no_location' }
  // Back to the last stored hour, or to the first recording when nothing is stored yet; the service goes back 92 days.
  const last = db.prepare('SELECT MAX(hour_ms) m FROM weather_hours').get().m
  const first = Math.min(db.prepare('SELECT MIN(start_ms) m FROM coverage_spans').get().m ?? now, db.prepare('SELECT MIN(start_ms) m FROM episodes').get().m ?? now)
  const pastDays = Math.max(2, Math.min(92, Math.ceil((now - (last ?? first)) / DAY) + 2))
  const rows = await fetchWeather({ ...place, pastDays, fetchImpl })
  return { enabled: true, stored: storeWeather(db, rows, now), past_days: pastDays }
}

export function startWeather({ db, cfg, log, now = Date.now, intervalMs = HOUR, fetchImpl = fetch }) {
  if (!cfg.weather?.enabled) return { stop: () => {}, run: async () => ({ enabled: false, stored: 0 }) }
  let wasFailing = false
  const run = async () => {
    try { const r = await updateWeather({ db, cfg, now: now(), fetchImpl }); if (r.reason) log?.warn('weather_skipped', { reason: r.reason }); else if (wasFailing || r.past_days > 3) log?.info('weather_updated', { stored: r.stored, past_days: r.past_days }); wasFailing = false; return r }
    catch (e) { if (!wasFailing) log?.warn('weather_failed', { message: String(e.message).slice(0, 200) }); wasFailing = true; return { enabled: true, stored: 0, error: true } }
  }
  const t = setInterval(run, intervalMs); t.unref?.(); setTimeout(run, 20_000).unref?.()
  return { stop: () => clearInterval(t), run }
}

// One line about a day: the sky over the daylight hours, the high and low, the strongest wind and the precipitation.
const SNOW = new Set([71, 73, 75, 77, 85, 86])
export function dayWeather(rows, a, b, light = null) {
  const day = rows.filter((r) => r.hour_ms >= a && r.hour_ms < b)
  if (!day.length) return null
  const [l0, l1] = light ?? [a + 7 * HOUR, a + 19 * HOUR]
  const lit = day.filter((r) => r.hour_ms + HOUR > l0 && r.hour_ms < l1)
  const use = lit.length ? lit : day
  const vals = (list, k) => list.map((r) => r[k]).filter((v) => v != null)
  const mean = (v) => (v.length ? v.reduce((s, x) => s + x, 0) / v.length : null)
  const temps = vals(day, 'temp_c'), cloud = mean(vals(use, 'cloud_pct')), winds = vals(day, 'wind_kmh')
  const precip = vals(day, 'precip_mm').reduce((s, x) => s + x, 0)
  const snow = day.some((r) => (r.precip_mm ?? 0) > 0 && SNOW.has(r.code))
  const sky = precip >= 1 ? (snow ? 'Snow' : 'Rain') : cloud == null ? null : cloud < 25 ? 'Clear' : cloud < 60 ? 'Partly cloudy' : cloud < 88 ? 'Mostly cloudy' : 'Overcast'
  return { sky, high_c: temps.length ? Math.max(...temps) : null, low_c: temps.length ? Math.min(...temps) : null, precip_mm: precip, snow, cloud_pct: cloud, wind_max_kmh: winds.length ? Math.max(...winds) : null, hours: day.length }
}
