// Everything the report says, computed from the database. Only confirmed episodes count toward totals;
// pending, unsure and rejected episodes are reported as counts only. (The Statistics tab of the review page
// passes include: 'detected' to count everything that has not been rejected; the report never does.)
import { gatherImpact } from './impact.mjs'
import fs from 'node:fs'
import path from 'node:path'
import { addDays, dayStartMs } from './period.mjs'
import { localParts, localDay, hhmm, daysOf, mergeIntervals, sumLen, overlapMs, addToHours, dowOfDay } from './time.mjs'
import { localToMs } from '../core/when.mjs'
import { ruleFor, ruleTrackRecord, RULE_REVIEWER } from '../daemon/autoreview.mjs'

const REASON_TEXT = {
  no_audio: 'no audio arrived from the camera', stall: 'the camera stream stalled', ffmpeg_exit: 'audio capture stopped', no_first_audio: 'the camera did not start sending audio',
  spawn_failed: 'audio capture could not start', no_password: 'camera password not set', open_failed: 'the camera could not be reached', ended: 'the stream ended',
  process_down: 'the logger was not running (computer off, asleep or program stopped)', host_sleep: 'the computer was asleep', disabled: 'the camera was switched off in the settings',
}
export const reasonText = (r) => REASON_TEXT[r] ?? (r ? r.replaceAll('_', ' ') : 'no record (the logger was not running)')

const jparse = (s, d = null) => { try { return JSON.parse(s) } catch { return d } }

function nightWindows(period, tz, night) {
  const [sh, sm] = night.start.split(':').map(Number), [eh, em] = night.end.split(':').map(Number)
  const crosses = eh * 60 + em <= sh * 60 + sm
  const out = []
  for (let day = addDays(period.fromDay, -1); day <= period.toDay; day = addDays(day, 1)) {
    const [y, m, d] = day.split('-').map(Number)
    const next = addDays(day, 1).split('-').map(Number)
    const a = localToMs(y, m, d, sh, sm, 0, tz)
    const b = crosses ? localToMs(next[0], next[1], next[2], eh, em, 0, tz) : localToMs(y, m, d, eh, em, 0, tz)
    out.push({ day, a, b })
  }
  return out
}

// Time with the microphone listening (or silent but alive) per day, and the gaps.
function coverageOf(db, period, tz, days, effToMs) {
  const spans = db.prepare("SELECT device_id, start_ms, end_ms, state, reason FROM coverage_spans WHERE end_ms > ? AND start_ms < ? ORDER BY start_ms").all(period.fromMs, effToMs)
  const listening = mergeIntervals(spans.filter((s) => s.state !== 'not_listening').map((s) => [Math.max(s.start_ms, period.fromMs), Math.min(s.end_ms, effToMs)]))
  const first = db.prepare('SELECT MIN(start_ms) m FROM coverage_spans').get().m
  const perDay = days.map((d) => {
    const w1 = Math.min(d.endMs, effToMs)
    const win = Math.max(0, w1 - d.startMs)
    const l = listening.reduce((t, [a, b]) => t + overlapMs(a, b, d.startMs, w1), 0)
    return { day: d.day, windowMs: win, listeningMs: l }
  })
  // gaps = the period (up to now) minus listening
  const gaps = []
  let cur = period.fromMs
  for (const [a, b] of [...listening, [effToMs, effToMs]]) { if (a > cur) gaps.push([cur, a]); cur = Math.max(cur, b) }
  const notListening = spans.filter((s) => s.state === 'not_listening')
  const gapRows = gaps.map(([a, b]) => {
    let best = null, bestOv = 0
    for (const s of notListening) { const o = overlapMs(a, b, s.start_ms, s.end_ms); if (o > bestOv) { bestOv = o; best = s } }
    return { start_ms: a, end_ms: b, ms: b - a, reason: best?.reason ?? null, recorded: Boolean(best) }
  })
  const windowMs = Math.max(0, effToMs - period.fromMs)
  const listeningMs = sumLen(listening)
  return { windowMs, listeningMs, pct: windowMs ? (100 * listeningMs) / windowMs : null, gaps: gapRows, perDay, firstRecordMs: first, effToMs }
}

export function gatherReport({ db, cfg, layout, period, now = Date.now(), thumbs = 8, manifest = null, include = 'confirmed' }) {
  const want = include === 'detected' ? (e) => e.status !== 'rejected' : (e) => e.status === 'confirmed'
  const sqlWant = (col) => (include === 'detected' ? `${col} != 'rejected'` : `${col} = 'confirmed'`)
  const tz = cfg.timezone
  const days = daysOf(period, tz)
  const effToMs = Math.min(period.toMs, now)
  const rows = db.prepare(`SELECT e.*, d.source_device_id AS source_id FROM episodes e LEFT JOIN devices d ON d.id = e.device_id
                           WHERE e.start_ms >= ? AND e.start_ms < ? ORDER BY e.start_ms`).all(period.fromMs, period.toMs)
  const counts = { confirmed: 0, pending: 0, unsure: 0, rejected: 0 }
  for (const e of rows) { if (e.status === 'confirmed') counts.confirmed++; else if (e.status === 'rejected') counts.rejected++; else if (e.status === 'unsure') counts.unsure++; else counts.pending++ }
  const confirmed = rows.filter(want)

  // review decisions
  const rev = db.prepare('SELECT episode_id, decision, reviewer, decided_ms FROM reviews WHERE id IN (SELECT MAX(id) FROM reviews GROUP BY episode_id)').all()
  const revBy = new Map(rev.map((r) => [r.episode_id, r]))

  // active (barking) intervals per episode, from the detections, clipped to the period
  const dets = db.prepare(`SELECT episode_id, start_ms, end_ms FROM detections WHERE episode_id IN (SELECT id FROM episodes WHERE ${sqlWant('status')} AND start_ms >= ? AND start_ms < ?) ORDER BY start_ms`).all(period.fromMs, period.toMs)
  const detBy = new Map()
  for (const d of dets) { if (!detBy.has(d.episode_id)) detBy.set(d.episode_id, []); detBy.get(d.episode_id).push([d.start_ms, d.end_ms]) }
  const clip = (iv) => iv.map(([a, b]) => [Math.max(a, period.fromMs), Math.min(b, effToMs)]).filter(([a, b]) => b > a)
  const activeOf = (e) => mergeIntervals(clip(detBy.get(e.id) ?? [[e.start_ms, e.end_ms]]))

  // voices heard (assisted grouping): per episode counts by named voice
  const barkRows = db.prepare(`SELECT d.episode_id AS eid, b.voice_id, v.name, b.onset_ms, b.dur_ms, b.usable FROM bark_features b JOIN detections d ON d.id = b.detection_id
                               JOIN episodes e ON e.id = d.episode_id LEFT JOIN voices v ON v.id = b.voice_id
                               WHERE ${sqlWant('e.status')} AND e.start_ms >= ? AND e.start_ms < ? ORDER BY b.onset_ms`).all(period.fromMs, period.toMs)
  const normName = (n) => (n ?? '').trim().replace(/\s+/g, ' ')
  const dogKey = (n) => normName(n).toLowerCase()
  const namedBarks = barkRows.filter((r) => r.voice_id != null && dogKey(r.name))
  const dogNames = new Map()   // key -> display name (the first spelling seen)
  for (const r of namedBarks) if (!dogNames.has(dogKey(r.name))) dogNames.set(dogKey(r.name), normName(r.name))
  const barksByEp = new Map()
  for (const r of barkRows) { if (!barksByEp.has(r.eid)) barksByEp.set(r.eid, []); barksByEp.get(r.eid).push(r) }

  const hourMs = new Array(24).fill(0)
  const dayStat = new Map(days.map((d) => [d.day, { day: d.day, episodes: 0, activeMs: 0, barks: 0, nightMs: 0, first: null, last: null }]))
  const nights = nightWindows(period, tz, cfg.night)
  const nightsHit = new Set()

  const episodes = confirmed.map((e) => {
    const active = activeOf(e)
    const activeMs = sumLen(active)
    for (const [a, b] of active) addToHours(hourMs, a, b, tz)
    // per-day split of barking time (midnight splits an episode between two days)
    for (const d of days) { const ms = active.reduce((t, [a, b]) => t + overlapMs(a, b, d.startMs, d.endMs), 0); if (ms) dayStat.get(d.day).activeMs += ms }
    let nightMs = 0
    for (const n of nights) {
      const ov = active.reduce((t, [a, b]) => t + overlapMs(a, b, n.a, n.b), 0)
      nightMs += ov
      if (overlapMs(e.start_ms, e.end_ms, n.a, n.b) > 0 && n.b > period.fromMs && n.a < effToMs) nightsHit.add(n.day)
      if (ov) for (const d of days) { const o = active.reduce((t, [a, b]) => t + overlapMs(Math.max(a, n.a), Math.min(b, n.b), d.startMs, d.endMs), 0); if (o) dayStat.get(d.day).nightMs += o }
    }
    const day = localDay(e.start_ms, tz)
    const ds = dayStat.get(day)
    if (ds) { ds.episodes++; ds.barks += e.barks_est ?? 0; ds.first = ds.first == null ? e.start_ms : Math.min(ds.first, e.start_ms); ds.last = ds.last == null ? e.end_ms : Math.max(ds.last, e.end_ms) }
    const heard = new Map()
    for (const r of barksByEp.get(e.id) ?? []) if (r.voice_id != null && dogKey(r.name)) heard.set(dogKey(r.name), (heard.get(dogKey(r.name)) ?? 0) + 1)
    const dogs = [...heard].filter(([, n]) => n >= 2).sort((a, b) => b[1] - a[1]).map(([k, n]) => ({ name: dogNames.get(k), barks: n }))
    const rv = revBy.get(e.id)
    return {
      id: e.id, status: e.status, start_ms: e.start_ms, end_ms: e.end_ms, day, duration_ms: e.end_ms - e.start_ms, active_ms: activeMs, night_ms: nightMs,
      barks_est: e.barks_est, peak_score: e.peak_score, source_id: e.source_id, excerpt_file_id: e.excerpt_file_id, dogs,
      has_bark_rows: (barksByEp.get(e.id) ?? []).length > 0, decision: rv?.decision ?? 'confirm', decided_ms: rv?.decided_ms ?? null, reviewer: rv?.reviewer ?? null,
    }
  })

  const cov = coverageOf(db, period, tz, days, effToMs)
  const covDay = new Map(cov.perDay.map((x) => [x.day, x]))
  const dayRows = days.map((d) => {
    const s = dayStat.get(d.day), c = covDay.get(d.day)
    return { ...s, dow: dowOfDay(d.day), windowMs: c.windowMs, listeningMs: c.listeningMs, listeningPct: c.windowMs ? (100 * c.listeningMs) / c.windowMs : null, future: d.startMs >= effToMs }
  })

  // nights: with listening in the (clipped) window vs. with barking
  const nightRows = nights.filter((n) => n.b > period.fromMs && n.a < effToMs).map((n) => {
    const a = Math.max(n.a, period.fromMs), b = Math.min(n.b, effToMs)
    const listened = b > a ? mergeIntervals(db.prepare("SELECT start_ms, end_ms FROM coverage_spans WHERE state != 'not_listening' AND end_ms > ? AND start_ms < ?").all(a, b).map((s) => [Math.max(a, s.start_ms), Math.min(b, s.end_ms)])) : []
    return { day: n.day, listenedMs: sumLen(listened), hit: nightsHit.has(n.day) }
  }).filter((n) => n.hit || (n.day >= period.fromDay && n.listenedMs >= 3_600_000))

  const totalActive = episodes.reduce((t, e) => t + e.active_ms, 0)
  const longest = episodes.reduce((m, e) => (!m || e.duration_ms > m.duration_ms ? e : m), null)
  const worst = dayRows.filter((d) => d.activeMs > 0).reduce((m, d) => (!m || d.activeMs > m.activeMs || (d.activeMs === m.activeMs && d.episodes > m.episodes) ? d : m), null)
  const summary = {
    episodes: episodes.length, activeMs: totalActive, spanMs: episodes.reduce((t, e) => t + e.duration_ms, 0), barks: episodes.reduce((t, e) => t + (e.barks_est ?? 0), 0),
    nightMs: episodes.reduce((t, e) => t + e.night_ms, 0), nightsWithBarking: nightRows.filter((n) => n.hit).length, nightsListened: nightRows.length,
    daysWithBarking: dayRows.filter((d) => d.episodes > 0 || d.activeMs > 0).length, days: days.length, longest, worst,
    barksMissing: episodes.some((e) => e.barks_est == null),
  }

  // per-dog section (only when a named voice has barks in the period)
  let dogs = null
  if (dogNames.size) {
    const perDog = new Map([...dogNames].map(([k, name]) => [k, { name, eps: new Set(), epBarks: new Map(), barks: 0, hours: new Array(24).fill(0), onsets: [] }]))
    for (const r of namedBarks) {
      const d = perDog.get(dogKey(r.name))
      d.barks++; d.onsets.push([r.onset_ms, r.onset_ms + r.dur_ms]); d.hours[localParts(r.onset_ms, tz).h]++
      d.epBarks.set(r.eid, (d.epBarks.get(r.eid) ?? 0) + 1)
    }
    const rowsOut = [...perDog.values()].map((d) => {
      const eps = [...d.epBarks].filter(([, n]) => n >= 2).map(([id]) => id)
      // barking time of one dog: barks of that dog less than 2 s apart form one burst; a burst runs from its first bark to the end of its last
      const iv = []
      let cur = null
      for (const [a, b] of d.onsets.sort((x, y) => x[0] - y[0])) { if (cur && a - cur[1] <= 2000) cur[1] = Math.max(cur[1], b); else { if (cur) iv.push(cur); cur = [a, b] } }
      if (cur) iv.push(cur)
      return { name: d.name, episodes: eps.length, barkingMs: sumLen(iv), barks: d.barks, hours: d.hours }
    }).sort((a, b) => b.barks - a.barks)
    const namedTotal = rowsOut.reduce((t, r) => t + r.barks, 0)
    const unassignedBarks = Math.max(0, summary.barks - namedTotal)
    const unHours = new Array(24).fill(0)
    for (const r of barkRows) if (!(r.voice_id != null && dogKey(r.name))) unHours[localParts(r.onset_ms, tz).h]++
    const unEps = episodes.filter((e) => !e.dogs.length).length
    dogs = { rows: rowsOut, unassigned: { episodes: unEps, barks: unassignedBarks, hours: unHours }, groupedPct: summary.barks ? (100 * namedTotal) / summary.barks : null }
  }

  // thumbnails of the longest episodes
  const topIds = new Set([...episodes].sort((a, b) => b.duration_ms - a.duration_ms || a.start_ms - b.start_ms).slice(0, thumbs).map((e) => e.id))
  for (const e of episodes) {
    if (!topIds.has(e.id) || !e.excerpt_file_id) continue
    const ex = db.prepare('SELECT id FROM files WHERE id = ?').get(e.excerpt_file_id)
    const sp = ex && db.prepare("SELECT * FROM files WHERE kind = 'spectrogram' AND deleted_ms IS NULL AND json_extract(derived_from, '$[0]') = ? ORDER BY id DESC LIMIT 1").get(ex.id)
    if (!sp) continue
    try {
      const png = fs.readFileSync(path.resolve(layout.mediaRoot, sp.path))
      const d = jparse(db.prepare('SELECT derivation FROM files WHERE id = ?').get(ex.id)?.derivation, {}) ?? {}
      e.thumb = { dataUri: 'data:image/png;base64,' + png.toString('base64'), window_start_ms: d.window_start_ms ?? sp.span_start_ms, window_end_ms: d.window_end_ms ?? sp.span_end_ms }
    } catch {}
  }

  // episodes accepted by the rule reviewer instead of by ear, and how the rule compares with the owner's decisions
  const byRule = episodes.filter((e) => e.reviewer === RULE_REVIEWER).length
  const ruleCfg = ruleFor(cfg)
  const rule = byRule ? { confirmed: byRule, rejectMaxS: ruleCfg.rejectMaxS, confirmMinS: ruleCfg.confirmMinS, minBarks: ruleCfg.minBarks, track: ruleTrackRecord(db, ruleCfg) } : null

  return {
    impact: gatherImpact({db, cfg, period, now, include}),
    rule, tz, period, generatedMs: now, effToMs, partial: effToMs < period.toMs, counts, episodes, days: dayRows, hours: hourMs, coverage: cov, nights: nightRows, summary, dogs,
    night: cfg.night, merge_gap_s: cfg.episodes.merge_gap_s, threshold: cfg.classifier.threshold, review_min_peak: cfg.classifier.review_min_peak,
    sources: [...new Set(episodes.map((e) => e.source_id).filter(Boolean))].sort(),
    meta: { title: cfg.report?.title || '', location: cfg.report?.location || '', prepared_by: cfg.report?.prepared_by || '' },
    manifest, hhmm: (ms) => hhmm(ms, tz),
  }
}
