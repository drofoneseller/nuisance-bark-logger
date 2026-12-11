// Episodes as CSV (confirmed episodes of the period). CRLF line ends, RFC 4180 quoting, and a leading apostrophe on
// text that a spreadsheet could read as a formula.
import { localDay, hhmmss } from './time.mjs'

const cell = (v) => {
  if (v == null) return ''
  let s = String(v)
  if (/^[=+\-@\t\r]/.test(s) && typeof v === 'string') s = "'" + s
  return /[",\r\n]/.test(s) ? '"' + s.replaceAll('"', '""') + '"' : s
}

export function episodesCsv(m) {
  const tz = m.tz
  const head = ['episode_id', 'date_local', 'start_local', 'end_local', 'duration_s', 'barking_s', 'night_barking_s', 'estimated_barks', 'peak_score', 'dogs_by_sound', 'reviewer_decision', 'decided_date_local', 'source_id']
  const lines = [head.join(',')]
  for (const e of m.episodes) {
    lines.push([e.id, localDay(e.start_ms, tz), hhmmss(e.start_ms, tz), hhmmss(e.end_ms, tz), Math.round(e.duration_ms / 1000), Math.round(e.active_ms / 1000), Math.round(e.night_ms / 1000),
      e.barks_est, e.peak_score.toFixed(3), e.dogs.map((d) => `${d.name} (${d.barks})`).join('; '), e.reviewer === 'rule' ? 'accepted_by_rule' : 'confirmed', e.decided_ms ? localDay(e.decided_ms, tz) : '', e.source_id].map(cell).join(','))
  }
  return lines.join('\r\n') + '\r\n'
}
