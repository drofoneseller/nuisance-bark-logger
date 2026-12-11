// Pin and unpin audio, and delete only what is eligible (DESIGN 10).
//   Pinned:   chunks overlapping [start - pad, end + pad] of an open, pending, unsure or confirmed episode.
//   Evidence: chunks overlapping a confirmed episode (never deleted automatically).
//   Rejected: pinned until the grace period after the latest decision, then back to the buffer; the
//             excerpt and spectrogram of the episode are deleted then.
//   Confirmed: the excerpt and spectrogram are evidence too, and anything with retention 'evidence' is never deleted here.
//   Unreviewed: an episode still pending review retention.unreviewed_days after it ended expires: status 'expired',
//             no pin, excerpt and spectrogram deleted. Open, unsure and confirmed episodes never expire.
//   Dropped:  excerpts and spectrograms whose episode no longer exists are deleted.
//   Superseded: an episode's excerpt is rendered again when the episode grows; the older copies (and their
//             spectrograms) are deleted. Only the current one is kept, and only it becomes evidence.
//   Video:    optional one-minute video files. Kept while they overlap an episode that still pins audio, and never longer
//             than video.keep_days (also for confirmed episodes: the audio is the evidence, the video is an aid).
//             Everything else goes after video.buffer_hours, once the audio of that time has been classified.
//   Buffer:   chunks that are classified, unpinned and older than retention.buffer_hours are deleted.
// Rows are never removed: deleted_ms and delete_reason are set.
import { applyAutoReview } from './autoreview.mjs'
import fs from 'node:fs'
import path from 'node:path'

const DAY = 86_400_000

function overlaps(a0, a1, b0, b1) { return a0 < b1 && b0 < a1 }

export function planPrune(db, cfg, now = Date.now()) {
  const padMs = cfg.episodes.pad_s * 1000
  const graceMs = cfg.retention.rejected_grace_days * DAY
  const eps = db.prepare(`SELECT e.id, e.device_id, e.start_ms, e.end_ms, e.status, e.excerpt_file_id,
      (SELECT decided_ms FROM reviews r WHERE r.episode_id = e.id ORDER BY r.id DESC LIMIT 1) AS decided_ms FROM episodes e`).all()
  const confirmed = new Set(eps.filter((e) => e.status === 'confirmed').map((e) => e.id))
  const pins = [] // { device_id, from, to, level: 'pinned' | 'evidence' }
  const expiredRejected = new Set()
  const unreviewedMs = (cfg.retention.unreviewed_days ?? 0) * DAY
  const allIds = new Set(eps.map((e) => e.id))
  const currentExcerpt = new Map(eps.map((e) => [e.id, e.excerpt_file_id]))
  const expiredUnreviewed = new Set(), expire = []
  for (const e of eps) {
    const win = [e.start_ms - padMs, e.end_ms + padMs]
    if (e.status === 'confirmed') pins.push({ device_id: e.device_id, from: win[0], to: win[1], level: 'evidence' })
    else if (e.status === 'rejected') {
      if (now - (e.decided_ms ?? 0) < graceMs) pins.push({ device_id: e.device_id, from: win[0], to: win[1], level: 'pinned' })
      else expiredRejected.add(e.id)
    } else if (e.status === 'expired') expiredUnreviewed.add(e.id)
    else if (e.status === 'pending_review' && unreviewedMs > 0 && now - e.end_ms >= unreviewedMs) { expiredUnreviewed.add(e.id); expire.push(e.id) }
    else pins.push({ device_id: e.device_id, from: win[0], to: win[1], level: 'pinned' })
  }
  const chunks = db.prepare(`SELECT f.id, f.path, f.device_id, f.span_start_ms s, f.span_end_ms e, f.retention, p.file_id AS classified
      FROM files f LEFT JOIN chunk_progress p ON p.file_id = f.id WHERE f.kind = 'chunk_flac' AND f.deleted_ms IS NULL`).all()
  const retentionChanges = [], deletes = []
  const cutoff = now - cfg.retention.buffer_hours * 3_600_000
  for (const c of chunks) {
    let level = 'buffer'
    for (const p of pins) {
      if ((p.device_id == null || c.device_id == null || p.device_id === c.device_id) && overlaps(c.s, c.e, p.from, p.to)) {
        if (p.level === 'evidence') { level = 'evidence'; break }
        level = 'pinned'
      }
    }
    if (c.retention === 'evidence' && level !== 'evidence') level = 'evidence' // never downgraded here
    if (level !== c.retention) retentionChanges.push({ id: c.id, path: c.path, from: c.retention, to: level })
    if (level === 'buffer' && c.classified && c.e < cutoff) deletes.push({ id: c.id, path: c.path, reason: 'buffer_expired' })
  }
  const vcfg = cfg.video ?? {}
  const vBuf = now - (vcfg.buffer_hours ?? 2) * 3_600_000, vMax = now - (vcfg.keep_days ?? 30) * DAY
  const firstUnclassified = Math.min(...chunks.filter((c) => !c.classified).map((c) => c.s), Infinity)
  const videos = db.prepare("SELECT id, path, device_id, span_start_ms s, span_end_ms e, retention FROM files WHERE kind = 'chunk_video' AND deleted_ms IS NULL").all()
  for (const v of videos) {
    const pinned = pins.some((p) => (p.device_id == null || v.device_id == null || p.device_id === v.device_id) && overlaps(v.s, v.e, p.from, p.to))
    const level = pinned ? 'pinned' : 'buffer'
    if (level !== v.retention) retentionChanges.push({ id: v.id, path: v.path, from: v.retention, to: level })
    if (v.e < vMax) deletes.push({ id: v.id, path: v.path, reason: 'video_expired' })
    else if (!pinned && v.e < vBuf && v.e <= firstUnclassified) deletes.push({ id: v.id, path: v.path, reason: 'video_buffer_expired' })
  }
  // Derived files: those of a confirmed episode are evidence; those of a rejected episode go after the grace period.
  const derived = db.prepare("SELECT id, kind, path, derivation, derived_from, retention FROM files WHERE kind IN ('excerpt','spectrogram') AND deleted_ms IS NULL").all()
  for (const f of derived) {
    let eid = null; try { eid = JSON.parse(f.derivation)?.episode_id } catch {}
    // Older than the episode's current excerpt (ids only grow, so a copy being written right now is never caught).
    const cur = eid != null ? currentExcerpt.get(eid) : null
    let of = f.id; if (f.kind === 'spectrogram') { try { of = JSON.parse(f.derived_from)?.[0] ?? null } catch { of = null } }
    if (cur != null && of != null && of < cur && f.retention !== 'evidence') { deletes.push({ id: f.id, path: f.path, reason: 'superseded' }); continue }
    if (eid != null && confirmed.has(eid)) { if (f.retention !== 'evidence') retentionChanges.push({ id: f.id, path: f.path, from: f.retention, to: 'evidence' }); continue }
    if (f.retention === 'evidence') continue
    if (eid != null && expiredRejected.has(eid)) deletes.push({ id: f.id, path: f.path, reason: 'rejected_grace_expired' })
    else if (eid != null && expiredUnreviewed.has(eid)) deletes.push({ id: f.id, path: f.path, reason: 'unreviewed_expired' })
    else if (eid != null && !allIds.has(eid)) deletes.push({ id: f.id, path: f.path, reason: 'episode_dropped' })
  }
  return { retentionChanges, deletes, expire }
}

export function applyPrune(db, layout, cfg, { now = Date.now(), dryRun = false } = {}) {
  const plan = planPrune(db, cfg, now)
  if (dryRun) return { ...plan, applied: false }
  const setRet = db.prepare('UPDATE files SET retention = ? WHERE id = ?')
  const markDel = db.prepare('UPDATE files SET deleted_ms = ?, delete_reason = ? WHERE id = ?')
  for (const c of plan.retentionChanges) setRet.run(c.to, c.id)
  const setExpired = db.prepare("UPDATE episodes SET status = 'expired', updated_ms = ? WHERE id = ? AND status = 'pending_review'")
  for (const id of plan.expire) setExpired.run(now, id)
  let removed = 0
  for (const d of plan.deletes) {
    const abs = path.resolve(layout.mediaRoot, d.path)
    if (!abs.startsWith(path.resolve(layout.mediaRoot) + path.sep)) continue
    let reason = d.reason
    try { fs.unlinkSync(abs); removed++ } catch (e) { if (e.code === 'ENOENT') reason = 'file_missing' ; else continue }
    markDel.run(now, reason, d.id)
  }
  return { ...plan, applied: true, removed }
}

export function startPruner({ db, layout, cfg, log, intervalMs = 600_000, reviewIntervalMs = 60_000, now = Date.now }) {
  // The rule reviewer runs every minute so a finished episode is decided promptly; pruning stays at ten minutes.
  const review = () => {
    try { const a = applyAutoReview(db, cfg, { now: now() }); if (a.confirmed.length || a.rejected.length) log?.info('auto_reviewed', { confirmed: a.confirmed.length, rejected: a.rejected.length, left: a.left }) } catch (e) { log?.error('auto_review_failed', { message: String(e.message).slice(0, 200) }) }
  }
  const run = () => {
    review()
    try { const r = applyPrune(db, layout, cfg, { now: now() }); if (r.removed || r.retentionChanges.length) log?.info('pruned', { removed: r.removed, retention_changes: r.retentionChanges.length }) } catch (e) { log?.error('prune_failed', { message: String(e.message).slice(0, 200) }) }
  }
  const t = setInterval(run, intervalMs); t.unref?.(); setTimeout(run, 30_000).unref?.()
  const t2 = cfg.auto_review?.enabled ? setInterval(review, reviewIntervalMs) : null; t2?.unref?.()
  return { stop: () => { clearInterval(t); if (t2) clearInterval(t2) }, run, review }
}
