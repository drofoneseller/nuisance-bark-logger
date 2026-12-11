// Reporting impact: discrete clock-hours, estimated bark counts and fully observed quiet periods.
// No claim about a dog's attendance can be inferred from these recordings.
import { addDays, dayStartMs } from './period.mjs'
import { localToMs } from '../core/when.mjs'
import { localParts, mergeIntervals, overlapMs, sumLen } from './time.mjs'

const HOUR = 3_600_000
const overlaps = (r, a, b) => r[0] < b && r[1] > a
const at = (day, hour, tz) => {
  const [y, m, d] = day.split('-').map(Number)
  return localToMs(y, m, d, hour, 0, 0, tz)
}

// The UTC start distinguishes the two occurrences of a local hour when DST ends.
function hourStarts(intervals, a, b, tz) {
  const hours = new Set()
  for (const [x, y] of intervals) {
    let cur = Math.max(x, a), end = Math.min(y, b)
    while (cur < end) {
      const p = localParts(cur, tz)
      const start = cur - (p.mi * 60 + p.s) * 1000 - ((cur % 1000) + 1000) % 1000
      hours.add(start)
      cur = Math.min(end, start + HOUR)
    }
  }
  return hours
}
export const affectedHours = (intervals, a, b, tz) => hourStarts(intervals, a, b, tz).size

export function computeImpact({ period, now, tz, episodes, detections, barks, coverage, mode = 'confirmed' }) {
  const end = Math.min(period.toMs, now)
  const selected = episodes.filter(e => mode === 'detected' ? e.status !== 'rejected' : e.status === 'confirmed')
  const wanted = new Set(selected.map(e => e.id))
  const detBy = new Map(), barkBy = new Map()
  for (const d of detections) {
    if (!detBy.has(d.episode_id)) detBy.set(d.episode_id, [])
    detBy.get(d.episode_id).push(d)
  }
  for (const b of barks) {
    if (!barkBy.has(b.detection_id)) barkBy.set(b.detection_id, [])
    barkBy.get(b.detection_id).push(b.onset_ms)
  }
  const chunks = [], uncertain = []
  for (const e of episodes) {
    const ds = detBy.get(e.id) ?? []
    const parts = ds.length ? ds : [{ start_ms:e.start_ms, end_ms:e.end_ms, barks_est:e.barks_est }]
    if (wanted.has(e.id)) {
      for (const d of parts) {
        const onsets = barkBy.get(d.id) ?? []
        const count = d.barks_est == null ? null : Math.max(0, Number(d.barks_est))
        chunks.push({ a:d.start_ms, b:d.end_ms, count,
                      onsets:count != null && onsets.length === count ? onsets : null })
      }
    } else if (e.status !== 'rejected') {
      uncertain.push(...parts.map(d => [d.start_ms, d.end_ms]))
    }
  }
  const active = mergeIntervals(chunks.map(c => [Math.max(c.a, period.fromMs), Math.min(c.b, end)]))
  const listening = mergeIntervals(coverage.filter(c => c.state !== 'not_listening').map(c => [c.start_ms, c.end_ms]))
  const countIn = (a, b) => {
    let count = 0, missing = false
    if (b <= a) return {barks:0, barks_incomplete:false}
    for (const c of chunks) {
      if (c.a >= b || c.b <= a) continue
      if (c.onsets) count += c.onsets.filter(t => t >= a && t < b).length
      else if (c.count != null && c.a >= a && c.b <= b) count += c.count
      else if (c.count !== 0) missing = true // Never invent a split count at midnight/noon/etc.
    }
    return { barks:count, barks_incomplete:missing }
  }
  const periods = [
    {key:'morning', label:'Morning', hours:'6am–noon', start:6, end:12},
    {key:'afternoon', label:'Afternoon', hours:'noon–6pm', start:12, end:18},
    {key:'evening_night', label:'Evening/night', hours:'6pm–6am next day', start:18, end:6},
  ]
  const summaries = Object.fromEntries(periods.map(p => [p.key, {label:p.label, hours:p.hours, bark_free:0, barking:0, incomplete:0, needs_review:0, in_progress:0, complete:0}]))
  const days = []
  for (let day = period.fromDay; day <= period.toDay; day = addDays(day, 1)) {
    const a = dayStartMs(day, tz), b = dayStartMs(addDays(day, 1), tz)
    const row = {day, ...countIn(a, Math.min(b, end)), clock_hours:affectedHours(active, a, b, tz), periods:{}}
    for (const p of periods) {
      const start = at(day, p.start, tz), finish = at(p.end < p.start ? addDays(day, 1) : day, p.end, tz)
      const lo = Math.max(start, period.fromMs), hi = Math.min(finish, end)
      const observed = hi > lo ? listening.reduce((n, iv) => n + overlapMs(...iv, lo, hi), 0) : 0
      const complete = start >= period.fromMs && finish <= end && observed >= finish - start
      const hit = active.some(iv => overlaps(iv, lo, hi) && hi > lo)
      const pending = uncertain.some(iv => overlaps(iv, lo, hi) && hi > lo)
      const state = hit ? 'barking' : pending ? 'needs_review' : start >= now || finish > now ? 'in_progress' : !complete ? 'incomplete' : 'bark_free'
      const value = {state, complete, ...countIn(lo, hi), clock_hours:affectedHours(active, lo, hi, tz),
                     listening_pct:finish > start ? 100 * observed / (finish - start) : null}
      row.periods[p.key] = value
      summaries[p.key][state]++
      if (complete) summaries[p.key].complete++
    }
    days.push(row)
  }
  const hoursOfDay = new Array(24).fill(0)
  for (const h of hourStarts(active, period.fromMs, end, tz)) hoursOfDay[localParts(h,tz).h]++
  return {mode, episodes:selected.length, ...countIn(period.fromMs, end), hours_of_day:hoursOfDay, clock_hours:affectedHours(active, period.fromMs, end, tz),
          periods:summaries, days, attendance:'not established by audio',
          note:'A clock-hour counts once if it contains barking; it does not mean continuous barking for that hour. Bark-free requires full recording coverage, a completed period and no unresolved detections. Nights are dated by the evening they begin. Bark counts are estimates; unavailable boundary splits are flagged.'}
}

export function gatherImpact({ db, cfg, period, now = Date.now(), include = 'confirmed' }) {
  const end = Math.min(period.toMs, now)
  const episodes = db.prepare('SELECT id, start_ms, end_ms, status, barks_est FROM episodes WHERE start_ms < ? AND end_ms > ? ORDER BY start_ms').all(end, period.fromMs)
  const detections = db.prepare('SELECT d.id, d.episode_id, d.start_ms, d.end_ms, d.barks_est FROM detections d JOIN episodes e ON e.id=d.episode_id WHERE e.start_ms < ? AND e.end_ms > ? ORDER BY d.start_ms').all(end, period.fromMs)
  const barks = db.prepare('SELECT b.detection_id, b.onset_ms FROM bark_features b JOIN detections d ON d.id=b.detection_id JOIN episodes e ON e.id=d.episode_id WHERE e.start_ms < ? AND e.end_ms > ? ORDER BY b.onset_ms').all(end, period.fromMs)
  const coverage = db.prepare('SELECT start_ms, end_ms, state FROM coverage_spans WHERE start_ms < ? AND end_ms > ?').all(end, period.fromMs)
  return computeImpact({period, now, tz:cfg.timezone, episodes, detections, barks, coverage, mode:include})
}
