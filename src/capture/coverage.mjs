// Coverage spans (DESIGN 6.4): every moment of a device's timeline is in exactly one span.
// A span row is opened with end_ms = start_ms and its end is advanced by touch() (heartbeat) and
// closed at the next transition, so spans tile the timeline with no overlap and no hole.
// Reasons recorded for not_listening spans. Earlier phases also wrote session_cap, ring_drop, auth_required, throttled
// and network (Ring); those rows stay as they are.
export const REASONS = ['no_first_audio', 'no_audio', 'stall', 'ffmpeg_exit', 'spawn_failed', 'no_password', 'open_failed', 'ended', 'process_down', 'host_sleep', 'disabled']

export class CoverageTracker {
  constructor(db, deviceId, { now = Date.now, backup247 = 'n/a' } = {}) {
    this.db = db; this.deviceId = deviceId; this.now = now; this.backup247 = backup247
    this.cur = null // { id, state, reason, verified, sessionId, startMs }
  }

  _open(at, state, { reason = null, verified = 1, sessionId = null }) {
    const backup = state === 'not_listening' ? this.backup247 : null
    const r = this.db.prepare(`INSERT INTO coverage_spans (device_id, start_ms, end_ms, state, verified, reason, session_id, backup_247)
                               VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(this.deviceId, at, at, state, verified, reason, sessionId, backup)
    this.cur = { id: Number(r.lastInsertRowid), state, reason, verified, sessionId, startMs: at }
  }

  // Start-up: record process_down from the previous run's last heartbeat to `at`, then open `state`.
  // `lastAliveMs` is the previous run's heartbeat (null if this is the first run for the device).
  begin(at, state, opts = {}, lastAliveMs = null) {
    const last = this.db.prepare('SELECT * FROM coverage_spans WHERE device_id = ? ORDER BY id DESC LIMIT 1').get(this.deviceId)
    if (last && lastAliveMs !== null) {
      const cut = Math.max(last.start_ms, Math.min(lastAliveMs, at))
      this.db.prepare('UPDATE coverage_spans SET end_ms = ? WHERE id = ?').run(cut, last.id)
      this._open(cut, 'not_listening', { reason: 'process_down' })
      this.db.prepare('UPDATE coverage_spans SET end_ms = ? WHERE id = ?').run(at, this.cur.id)
    } else if (last) {
      this.db.prepare('UPDATE coverage_spans SET end_ms = ? WHERE id = ?').run(Math.max(at, last.end_ms), last.id)
    }
    this._open(Math.max(at, last ? Math.max(last.end_ms, at) : at), state, opts)
  }

  transition(at, state, { reason = null, verified = 1, sessionId = null } = {}) {
    const c = this.cur
    if (c && c.state === state && c.reason === reason && c.verified === verified && c.sessionId === sessionId) return
    const t = c ? Math.max(at, c.startMs) : at
    if (c) this.db.prepare('UPDATE coverage_spans SET end_ms = ? WHERE id = ?').run(t, c.id)
    this._open(t, state, { reason, verified, sessionId })
  }

  touch(at = this.now()) {
    if (this.cur) { const t = Math.max(at, this.cur.startMs); this.db.prepare('UPDATE coverage_spans SET end_ms = ? WHERE id = ?').run(t, this.cur.id) }
  }
}

// Summarise coverage in [fromMs, toMs]: totals per state, from the table.
export function summarize(db, deviceId, fromMs, toMs) {
  const rows = db.prepare('SELECT * FROM coverage_spans WHERE device_id = ? AND end_ms > ? AND start_ms < ? ORDER BY start_ms').all(deviceId, fromMs, toMs)
  const out = { listening: 0, silent: 0, silent_unverified: 0, not_listening: 0, by_reason: {} }
  for (const r of rows) {
    const ms = Math.min(r.end_ms, toMs) - Math.max(r.start_ms, fromMs)
    if (r.state === 'not_listening') { out.not_listening += ms; out.by_reason[r.reason ?? 'unknown'] = (out.by_reason[r.reason ?? 'unknown'] ?? 0) + ms }
    else if (r.state === 'silent') out[r.verified ? 'silent' : 'silent_unverified'] += ms
    else out.listening += ms
  }
  // Time before the first recorded span is unknown, not "not listening": measure from the first span.
  const first = rows.length ? Math.max(fromMs, rows[0].start_ms) : fromMs
  const total = toMs - first
  out.total_ms = total
  out.coverage_pct = total > 0 ? ((out.listening + out.silent + out.silent_unverified) / total) * 100 : null
  return out
}

// Check that a device's spans tile their range: returns a list of problems (empty = fine).
export function checkTiling(db, deviceId) {
  const rows = db.prepare('SELECT * FROM coverage_spans WHERE device_id = ? ORDER BY start_ms, id').all(deviceId)
  const problems = []
  for (let i = 1; i < rows.length; i++) {
    if (rows[i].start_ms < rows[i - 1].end_ms) problems.push(`overlap between span ${rows[i - 1].id} and ${rows[i].id}`)
    else if (rows[i].start_ms > rows[i - 1].end_ms) problems.push(`hole between span ${rows[i - 1].id} and ${rows[i].id}`)
  }
  return problems
}
