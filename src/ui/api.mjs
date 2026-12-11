// Review API (DESIGN 11 and 17). Pure functions over the database plus file serving with ranges.
import fs from 'node:fs'
import path from 'node:path'

export const UI_VERSION = '1'
const MIME = { '.flac': 'audio/flac', '.png': 'image/png', '.mp4': 'video/mp4', '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8' }
const SERVABLE = new Set(['excerpt', 'spectrogram'])

export class HttpError extends Error { constructor(status, message) { super(message); this.status = status } }

const jparse = (s, d = null) => { try { return JSON.parse(s) } catch { return d } }

export function episodeRow(r) {
  return { ...r, flags: jparse(r.flags, {}) ?? {} }
}

// ---- listing ----
const TABS = {
  pending: "status = 'pending_review' AND COALESCE(json_extract(flags, '$.low_confidence'), 0) = 0",
  low: "status = 'pending_review' AND json_extract(flags, '$.low_confidence') = 1",
  open: "status = 'open'", unsure: "status = 'unsure'", confirmed: "status = 'confirmed'", rejected: "status = 'rejected'",
}

export function listEpisodes(db, { status, from, to, limit = 200 } = {}) {
  const where = [], args = []
  if (status) {
    if (TABS[status]) where.push(TABS[status])
    else throw new HttpError(400, 'unknown status')
  }
  if (from) { where.push('end_ms >= ?'); args.push(Number(from)) }
  if (to) { where.push('start_ms <= ?'); args.push(Number(to)) }
  const order = status === 'pending' || status === 'low' || status === 'open' ? 'ASC' : 'DESC'
  const rows = db.prepare(`SELECT * FROM episodes ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY start_ms ${order} LIMIT ?`).all(...args, Math.min(Number(limit) || 200, 500))
  return rows.map(episodeRow)
}

export function tabCounts(db) {
  const out = {}
  for (const [k, w] of Object.entries(TABS)) out[k] = db.prepare(`SELECT COUNT(*) c FROM episodes WHERE ${w}`).get().c
  return out
}

// ---- episode detail ----
function excerptInfo(db, ep) {
  if (!ep.excerpt_file_id) return null
  const f = db.prepare('SELECT * FROM files WHERE id = ? AND deleted_ms IS NULL').get(ep.excerpt_file_id)
  if (!f) return null
  const d = jparse(f.derivation, {}) ?? {}
  const sp = db.prepare("SELECT * FROM files WHERE kind = 'spectrogram' AND deleted_ms IS NULL AND json_extract(derived_from, '$[0]') = ?").get(f.id)
  return { file: f, spectrogram: sp ?? null, window_start_ms: d.window_start_ms ?? f.span_start_ms, window_end_ms: d.window_end_ms ?? f.span_end_ms, audio_source: d.audio_source ?? null }
}

// Which voices (assisted grouping of barks by sound) were heard in an episode: [{ voice_id, name, barks }], with the
// barks not placed in any voice under voice_id null. Counts barks found by the bark finder (an estimate).
export function voicesHeard(db, episodeId) {
  return db.prepare(`SELECT b.voice_id, v.name, COUNT(*) AS barks FROM bark_features b
                     JOIN detections d ON d.id = b.detection_id LEFT JOIN voices v ON v.id = b.voice_id
                     WHERE d.episode_id = ? AND b.usable = 1 GROUP BY b.voice_id ORDER BY barks DESC`).all(episodeId)
}

// No minimum listening time: the reviewer decides how much to hear. What was played is still recorded with each decision.
export function requiredPlayS() { return 0 }

export function getEpisode(db, id, cfg) {
  const r = db.prepare('SELECT * FROM episodes WHERE id = ?').get(id)
  if (!r) throw new HttpError(404, 'no such episode')
  const ep = episodeRow(r)
  const ex = excerptInfo(db, r)
  const pad = cfg.episodes.pad_s * 1000
  const detections = db.prepare('SELECT id, source, start_ms, end_ms, peak_score, mean_score, barks_est, top_classes FROM detections WHERE episode_id = ? ORDER BY start_ms').all(id)
    .map((d) => ({ ...d, top_classes: jparse(d.top_classes, []) }))
  const reviews = db.prepare('SELECT id, decision, reviewer, decided_ms, note, played_s FROM reviews WHERE episode_id = ? ORDER BY id').all(id)
  return {
    episode: ep, detections, reviews, voices: voicesHeard(db, id),
    excerpt: ex ? { file_id: ex.file.id, spectrogram_file_id: ex.spectrogram?.id ?? null, window_start_ms: ex.window_start_ms, window_end_ms: ex.window_end_ms, audio_source: ex.audio_source } : null,
    required_play_s: requiredPlayS(ep),
    // One-minute video files that overlap the episode and its padding (present only when video capture is on).
    video: db.prepare("SELECT id AS file_id, span_start_ms AS start_ms, span_end_ms AS end_ms FROM files WHERE kind = 'chunk_video' AND device_id IS ? AND deleted_ms IS NULL AND span_end_ms > ? AND span_start_ms < ? ORDER BY span_start_ms").all(r.device_id, r.start_ms - pad, r.end_ms + pad),
  }
}

// ---- review ----
export function unionLength(ranges, lo, hi) {
  const iv = ranges.map(([a, b]) => [Math.max(a, lo), Math.min(b, hi)]).filter(([a, b]) => b > a).sort((x, y) => x[0] - y[0])
  let total = 0, cs = null, ce = null
  for (const [a, b] of iv) {
    if (ce === null || a > ce) { if (ce !== null) total += ce - cs; cs = a; ce = b } else ce = Math.max(ce, b)
  }
  if (ce !== null) total += ce - cs
  return total
}

function cleanRanges(played) {
  if (!Array.isArray(played) || played.length > 2000) throw new HttpError(400, 'played must be a list of [from_s, to_s] pairs')
  return played.map((p) => {
    if (!Array.isArray(p) || p.length !== 2 || !p.every((x) => typeof x === 'number' && Number.isFinite(x)) || p[0] < 0 || p[1] < p[0]) throw new HttpError(400, 'bad played range')
    return [Math.round(p[0] * 1000) / 1000, Math.round(p[1] * 1000) / 1000]
  })
}

const STATUS_OF = { confirm: 'confirmed', reject: 'rejected', unsure: 'unsure' }

export function submitReview(db, cfg, id, body, now = Date.now(), { reviewer: reviewerOverride = null } = {}) {
  const decision = body?.decision
  if (!STATUS_OF[decision]) throw new HttpError(400, 'decision must be confirm, reject or unsure')
  const note = body.note == null ? null : String(body.note).slice(0, 2000)
  const r = db.prepare('SELECT * FROM episodes WHERE id = ?').get(id)
  if (!r) throw new HttpError(404, 'no such episode')
  if (r.status === 'open') throw new HttpError(409, 'the episode is still open; wait until it ends')
  const played = cleanRanges(body.played ?? [])
  const ex = excerptInfo(db, r)
  const detail = getEpisode(db, id, cfg)
  let playedS = 0
  if (ex) {
    const off = (r.start_ms - ex.window_start_ms) / 1000
    playedS = unionLength(played, off, off + (r.end_ms - r.start_ms) / 1000)
  }
  if (decision === 'confirm') {
    if (!ex) throw new HttpError(409, 'there is no audio for this episode to listen to')
  }
  const pad = cfg.episodes.pad_s * 1000
  const chunks = db.prepare(`SELECT id, sha256 FROM files WHERE kind = 'chunk_flac' AND device_id IS ? AND deleted_ms IS NULL AND span_end_ms > ? AND span_start_ms < ? ORDER BY span_start_ms`).all(r.device_id, r.start_ms - pad, r.end_ms + pad)
  const snapshot = {
    episode: r, flags: jparse(r.flags, {}),
    excerpt: ex ? { id: ex.file.id, sha256: ex.file.sha256 } : null,
    spectrogram: ex?.spectrogram ? { id: ex.spectrogram.id, sha256: ex.spectrogram.sha256 } : null,
    chunks, voices: detail.voices,
    detection_ids: detail.detections.map((d) => d.id),
  }
  const reviewer = (reviewerOverride || cfg.review.reviewer || 'owner').slice(0, 100)
  db.exec('BEGIN IMMEDIATE')
  try {
    const rid = Number(db.prepare(`INSERT INTO reviews (episode_id, decision, reviewer, decided_ms, note, played_json, played_s, ui_version, snapshot_json)
                                   VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(id, decision, reviewer, now, note, JSON.stringify(played), playedS, UI_VERSION, JSON.stringify(snapshot)).lastInsertRowid)
    db.prepare('UPDATE episodes SET status = ?, updated_ms = ? WHERE id = ?').run(STATUS_OF[decision], now, id)
    db.exec('COMMIT')
    return { review_id: rid, status: STATUS_OF[decision], played_s: playedS }
  } catch (e) { db.exec('ROLLBACK'); throw e }
}

// ---- coverage ----
export function coverageForDay(db, day, tz) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) throw new HttpError(400, 'day must be YYYY-MM-DD')
  const [y, m, d] = day.split('-').map(Number)
  // Local midnight to next local midnight in tz.
  const localMidnight = (yy, mm, dd) => {
    let guess = Date.UTC(yy, mm - 1, dd)
    for (let i = 0; i < 2; i++) {
      const parts = Object.fromEntries(new Intl.DateTimeFormat('en-CA', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' }).formatToParts(new Date(guess)).map((p) => [p.type, p.value]))
      const asUtc = Date.UTC(+parts.year, +parts.month - 1, +parts.day, +parts.hour, +parts.minute, +parts.second)
      guess += Date.UTC(yy, mm - 1, dd) - asUtc
    }
    return guess
  }
  const from = localMidnight(y, m, d), to = localMidnight(...(() => { const n = new Date(Date.UTC(y, m - 1, d + 1)); return [n.getUTCFullYear(), n.getUTCMonth() + 1, n.getUTCDate()] })())
  const spans = db.prepare('SELECT device_id, start_ms, end_ms, state, verified, reason FROM coverage_spans WHERE end_ms > ? AND start_ms < ? ORDER BY device_id, start_ms').all(from, to)
    .map((s) => ({ ...s, start_ms: Math.max(s.start_ms, from), end_ms: Math.min(s.end_ms, to) }))
  const episodes = db.prepare('SELECT id, start_ms, end_ms, status FROM episodes WHERE end_ms > ? AND start_ms < ?').all(from, to)
  return { day, from_ms: from, to_ms: to, spans, episodes }
}

// ---- files with ranges ----
export function resolveFile(db, layout, id, { onlyKinds = SERVABLE } = {}) {
  const f = db.prepare('SELECT * FROM files WHERE id = ?').get(id)
  if (!f || f.deleted_ms || !onlyKinds.has(f.kind)) throw new HttpError(404, 'no such file')
  const root = path.resolve(layout.mediaRoot)
  const abs = path.resolve(root, f.path)
  if (!abs.startsWith(root + path.sep)) throw new HttpError(404, 'no such file')
  let st; try { st = fs.statSync(abs) } catch { throw new HttpError(404, 'file is missing') }
  return { file: f, abs, size: st.size }
}

export function sendFile(req, res, abs, size, mime) {
  const range = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range ?? '')
  let start = 0, end = size - 1, status = 200
  const headers = { 'content-type': mime, 'accept-ranges': 'bytes', 'cache-control': 'private, max-age=60', 'x-content-type-options': 'nosniff' }
  if (range && (range[1] || range[2])) {
    if (range[1] === '') { start = Math.max(0, size - Number(range[2])) } else { start = Number(range[1]); if (range[2]) end = Math.min(end, Number(range[2])) }
    if (start > end || start >= size) { res.writeHead(416, { 'content-range': `bytes */${size}` }); return res.end() }
    status = 206; headers['content-range'] = `bytes ${start}-${end}/${size}`
  }
  headers['content-length'] = end - start + 1
  res.writeHead(status, headers)
  if (req.method === 'HEAD') return res.end()
  fs.createReadStream(abs, { start, end }).pipe(res)
}

export const mimeFor = (file) => MIME[path.extname(file)] ?? 'application/octet-stream'
