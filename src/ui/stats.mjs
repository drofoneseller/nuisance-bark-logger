// Figures for the Statistics tab of the review page. The same arithmetic and charts as the printed report
// (src/report), over the last N local days, either for confirmed episodes only or for everything detected
// that has not been rejected. Nothing here is evidence: the report and the manifest are.
import { gatherReport } from '../report/data.mjs'
import { heatmapSvg, heatLegendHtml, hourChartSvg } from '../report/charts.mjs'
import { periodFromArgs, addDays } from '../report/period.mjs'
import { localDay } from '../report/time.mjs'

export function statsFor({ db, cfg, layout, now = Date.now(), days = 30, mode = 'detected' }) {
  const tz = cfg.timezone
  const n = Math.max(1, Math.min(400, Math.floor(Number(days)) || 30))
  const include = mode === 'confirmed' ? 'confirmed' : 'detected'
  const toDay = localDay(now, tz)
  let fromDay = addDays(toDay, -(n - 1))
  // do not show days from before the logger existed
  const firstMs = Math.min(db.prepare('SELECT MIN(start_ms) m FROM coverage_spans').get().m ?? Infinity, db.prepare('SELECT MIN(start_ms) m FROM episodes').get().m ?? Infinity)
  if (Number.isFinite(firstMs)) { const fd = localDay(firstMs, tz); if (fd > fromDay) fromDay = fd > toDay ? toDay : fd }
  const period = periodFromArgs({ from: fromDay, to: toDay }, tz)
  const m = gatherReport({ db, cfg, layout, period, now, thumbs: 0, include })
  const s = m.summary
  const hourMin = m.hours.map((ms) => ms / 60_000)
  const ep = (e) => e && { id: e.id, start_ms: e.start_ms, end_ms: e.end_ms, duration_ms: e.duration_ms, active_ms: e.active_ms, night_ms: e.night_ms, barks_est: e.barks_est, peak_score: e.peak_score, status: e.status }
  return {
    impact: m.impact,
    mode: include, requested_days: n, period: { from_day: period.fromDay, to_day: period.toDay, days: period.days }, night: m.night, counts: m.counts,
    summary: {
      episodes: s.episodes, episode_span_ms: s.spanMs, active_ms: s.activeMs, barks: s.barks, barks_missing: s.barksMissing, night_ms: s.nightMs, nights_with_barking: s.nightsWithBarking, nights_listened: s.nightsListened,
      days_with_barking: s.daysWithBarking, days: s.days, longest: ep(s.longest), worst_day: s.worst && { day: s.worst.day, active_ms: s.worst.activeMs, episodes: s.worst.episodes },
      listening_pct: m.coverage.pct,
    },
    days: m.days.filter((d) => !d.future).map((d) => ({ day: d.day, episodes: d.episodes, active_ms: d.activeMs, barks: d.barks, night_ms: d.nightMs, first_ms: d.first, last_ms: d.last, listening_pct: d.listeningPct })),
    hours_min: hourMin,
    top: [...m.episodes].sort((a, b) => b.active_ms - a.active_ms || a.start_ms - b.start_ms).slice(0, 10).map(ep),
    svg: { heatmap: heatmapSvg(m.days), legend: heatLegendHtml(), hours: hourChartSvg(hourMin, { night: m.night, unit: 'minutes of barking' }) },
  }
}
