// The History view: one entry per local day with how much barking there was and when, each episode as a log
// line, sunrise and sunset when a location is configured, and the day's weather when weather is turned on.
// Confirmed episodes (by the owner or the rule reviewer) are counted; episodes still open or waiting for a
// decision are listed but not counted; rejected ones are left out. A view for the screen, not evidence: the
// report and its manifest are.
import { addDays, dayStartMs } from '../report/period.mjs'
import { localDay, mergeIntervals, overlapMs, sumLen } from '../report/time.mjs'
import { sunTimes } from '../core/sun.mjs'
import { dayWeather } from '../daemon/weather.mjs'

const HOUR = 3_600_000
const SKY_ORDER = ['Clear', 'Partly cloudy', 'Mostly cloudy', 'Overcast', 'Rain', 'Snow']

export function historyFor({ db, cfg, now = Date.now(), days = 14 }) {
  const tz = cfg.timezone
  const n = Math.max(1, Math.min(400, Math.floor(Number(days)) || 14))
  const toDay = localDay(now, tz)
  let fromDay = addDays(toDay, -(n - 1))
  const firstMs = Math.min(db.prepare('SELECT MIN(start_ms) m FROM coverage_spans').get().m ?? Infinity, db.prepare('SELECT MIN(start_ms) m FROM episodes').get().m ?? Infinity)
  if (Number.isFinite(firstMs)) { const fd = localDay(firstMs, tz); if (fd > fromDay) fromDay = fd > toDay ? toDay : fd }
  const fromMs = dayStartMs(fromDay, tz), toMs = dayStartMs(addDays(toDay, 1), tz)
  const lat = Number(cfg.location?.lat), lon = Number(cfg.location?.lon)
  const hasPlace = cfg.location?.lat != null && cfg.location?.lon != null && Number.isFinite(lat) && Number.isFinite(lon)

  const eps = db.prepare(`SELECT id, start_ms, end_ms, active_ms, barks_est, peak_score, status FROM episodes
                          WHERE end_ms > ? AND start_ms < ? AND status IN ('confirmed', 'pending_review', 'open', 'unsure') ORDER BY start_ms`).all(fromMs, toMs)
  const byRule = new Set(db.prepare("SELECT episode_id FROM reviews WHERE id IN (SELECT MAX(id) FROM reviews GROUP BY episode_id) AND reviewer = 'rule'").all().map((r) => r.episode_id))
  const dets = db.prepare('SELECT episode_id, start_ms, end_ms FROM detections WHERE episode_id IS NOT NULL AND end_ms > ? AND start_ms < ? ORDER BY start_ms').all(fromMs - 3_600_000, toMs + 3_600_000)
  const detBy = new Map()
  for (const d of dets) { if (!detBy.has(d.episode_id)) detBy.set(d.episode_id, []); detBy.get(d.episode_id).push([d.start_ms, d.end_ms]) }
  const activeOf = (e) => mergeIntervals(detBy.get(e.id) ?? [[e.start_ms, e.end_ms]])
  const listening = mergeIntervals(db.prepare("SELECT start_ms, end_ms FROM coverage_spans WHERE state != 'not_listening' AND end_ms > ? AND start_ms < ?").all(fromMs, toMs).map((s) => [s.start_ms, s.end_ms]))
  const wx = db.prepare('SELECT hour_ms, temp_c, precip_mm, cloud_pct, wind_kmh, code FROM weather_hours WHERE hour_ms >= ? AND hour_ms < ? ORDER BY hour_ms').all(fromMs - HOUR, toMs)
  const wxAt = new Map(wx.map((r) => [r.hour_ms, r]))

  const out = []
  for (let day = toDay; day >= fromDay; day = addDays(day, -1)) {
    const a = dayStartMs(day, tz), b = dayStartMs(addDays(day, 1), tz), end = Math.min(b, now)
    const sun = hasPlace ? sunTimes(day, lat, lon) : { sunrise_ms: null, sunset_ms: null }
    const light = sun.sunrise_ms != null && sun.sunset_ms != null ? [sun.sunrise_ms, sun.sunset_ms] : null
    const t = { episodes: 0, active_ms: 0, barks: 0, daylight_ms: light ? 0 : null, dark_ms: light ? 0 : null, not_counted: 0, longest_ms: 0 }
    const list = []
    for (const e of eps) {
      if (e.end_ms <= a || e.start_ms >= b) continue
      const iv = activeOf(e)
      const ms = iv.reduce((s, [x, y]) => s + overlapMs(x, y, a, b), 0)
      const startsToday = e.start_ms >= a
      const counted = e.status === 'confirmed'
      if (counted) {
        t.active_ms += ms
        if (light) { const l = iv.reduce((s, [x, y]) => s + overlapMs(Math.max(x, a), Math.min(y, b), light[0], light[1]), 0); t.daylight_ms += l; t.dark_ms += ms - l }
        if (startsToday) { t.episodes++; t.barks += e.barks_est ?? 0; t.longest_ms = Math.max(t.longest_ms, e.end_ms - e.start_ms) }
      } else if (startsToday) t.not_counted++
      list.push({ id: e.id, start_ms: e.start_ms, end_ms: e.end_ms, active_ms: sumLen(iv), barks_est: e.barks_est, peak_score: e.peak_score, status: e.status, by_rule: byRule.has(e.id), continues: !startsToday, temp_c: wxAt.get(Math.floor(e.start_ms / HOUR) * HOUR)?.temp_c ?? null })
    }
    const win = Math.max(0, end - a)
    const heard = listening.reduce((s, [x, y]) => s + overlapMs(x, y, a, end), 0)
    out.push({ day, start_ms: a, end_ms: b, sunrise_ms: sun.sunrise_ms, sunset_ms: sun.sunset_ms, totals: t, listening_pct: win ? (100 * heard) / win : null, partial: end < b, weather: dayWeather(wx, a, b, light), episodes: list })
  }
  // Barking by kind of day: whole days only, with weather and with the logger listening at least 90% of the day.
  const groups = new Map()
  for (const d of out) {
    if (d.partial || !d.weather?.sky || !(d.listening_pct >= 90)) continue
    const g = groups.get(d.weather.sky) ?? { sky: d.weather.sky, days: 0, active_ms: 0, episodes: 0, high_c: 0 }
    g.days++; g.active_ms += d.totals.active_ms; g.episodes += d.totals.episodes; g.high_c += d.weather.high_c ?? 0
    groups.set(d.weather.sky, g)
  }
  const byWeather = SKY_ORDER.filter((s) => groups.has(s)).map((s) => { const g = groups.get(s); return { sky: s, days: g.days, avg_active_ms: g.active_ms / g.days, avg_episodes: g.episodes / g.days, avg_high_c: g.high_c / g.days } })
  return { timezone: tz, has_location: hasPlace, weather_on: !!cfg.weather?.enabled, units: cfg.weather?.units === 'us' ? 'us' : 'metric', requested_days: n, from_day: fromDay, to_day: toDay, by_weather: byWeather, days: out }
}
