// Runs the Python classifier worker as a child, restarts it with backoff, and raises worker alert
// states in the alerts table (delivery comes in phase 4): crash loop, and falling behind.
import { spawn as nodeSpawn } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { pythonFor, REPO } from '../core/python.mjs'


export function raiseAlert(db, key, severity, message, now = Date.now()) {
  const open = db.prepare('SELECT id FROM alerts WHERE key = ? AND resolved_ms IS NULL').get(key)
  if (open) db.prepare('UPDATE alerts SET last_ms = ?, count = count + 1, message = ? WHERE id = ?').run(now, message, open.id)
  else db.prepare('INSERT INTO alerts (key, severity, first_ms, last_ms, count, message) VALUES (?, ?, ?, ?, 1, ?)').run(key, severity, now, now, message)
}
export function resolveAlert(db, key, now = Date.now()) {
  db.prepare('UPDATE alerts SET resolved_ms = ? WHERE key = ? AND resolved_ms IS NULL').run(now, key)
}

export class WorkerSupervisor {
  constructor({ db, layout, cfg, log, now = Date.now, spawn = nodeSpawn, command = null, backoffMs = [1000, 2000, 5000, 15_000, 60_000], loopLimit = 5, loopWindowMs = 300_000, healthyMs = 120_000, lagCheckMs = 60_000 }) {
    Object.assign(this, { db, layout, cfg, log, now, spawn, backoffMs, loopLimit, loopWindowMs, healthyMs, lagCheckMs })
    this.command = command ?? [pythonFor(cfg), ['-I', path.join(REPO, 'classify', 'worker.py'), '--home', layout.home, '--poll', String(cfg.worker.poll_s)]]
    this.child = null; this.stopped = true; this.exits = []; this.restarts = 0; this.attempt = 0
    this.state = 'stopped'; this.lagS = 0; this.timers = new Set()
  }

  start() {
    this.stopped = false
    this._spawn()
    const t = setInterval(() => this.checkLag(), this.lagCheckMs); t.unref?.(); this.timers.add(t)
    return this
  }

  _spawn() {
    if (this.stopped) return
    const [cmd, args] = this.command
    const started = this.now()
    let child
    try { child = this.spawn(cmd, args, { stdio: ['ignore', 'ignore', 'pipe'], env: { PATH: process.env.PATH, HOME: process.env.HOME } }) } catch (e) { this.log?.error('worker_spawn_failed', { message: String(e.message).slice(0, 200) }); return this._onExit(started, null) }
    this.child = child; this.state = this.state === 'crash_loop' ? 'crash_loop' : 'running'
    child.stderr?.on('data', (d) => this.log?.warn('worker_stderr', { text: String(d).slice(0, 400) }))
    child.on('error', (e) => this.log?.error('worker_error', { message: String(e.message).slice(0, 200) }))
    child.on('exit', (code, sig) => this._onExit(started, code ?? sig))
    this.log?.info('worker_started', { pid: child.pid })
  }

  _onExit(startedMs, code) {
    this.child = null
    if (this.stopped) { this.state = 'stopped'; return }
    const t = this.now()
    this.exits = this.exits.filter((x) => t - x < this.loopWindowMs); this.exits.push(t)
    if (t - startedMs >= this.healthyMs) { this.attempt = 0; this.exits = [t]; if (this.state === 'crash_loop') { this.state = 'running'; resolveAlert(this.db, 'worker_crash_loop', t) } }
    if (this.exits.length >= this.loopLimit && this.state !== 'crash_loop') {
      this.state = 'crash_loop'; raiseAlert(this.db, 'worker_crash_loop', 'error', `classifier worker exited ${this.exits.length} times in ${Math.round(this.loopWindowMs / 60000)} minutes`, t)
    }
    const wait = this.backoffMs[Math.min(this.attempt++, this.backoffMs.length - 1)]
    this.restarts++
    this.log?.warn('worker_exited', { code, restart_in_ms: wait })
    this.retryTimer = setTimeout(() => { this.retryTimer = null; this._spawn() }, wait)
  }

  // Lag: age of the oldest closed chunk that has not been classified.
  checkLag() {
    const r = this.db.prepare(`SELECT MIN(f.span_end_ms) m FROM files f LEFT JOIN chunk_progress p ON p.file_id = f.id
                               WHERE f.kind = 'chunk_flac' AND f.deleted_ms IS NULL AND p.file_id IS NULL AND f.span_end_ms IS NOT NULL`).get()
    const t = this.now()
    this.lagS = r.m ? Math.max(0, Math.round((t - r.m) / 1000)) : 0
    if (this.lagS > this.cfg.worker.lag_alert_min * 60) raiseAlert(this.db, 'worker_behind', 'warning', `classifier is ${Math.round(this.lagS / 60)} minutes behind`, t)
    else resolveAlert(this.db, 'worker_behind', t)
    return this.lagS
  }

  status() { return { state: this.state, pid: this.child?.pid ?? null, restarts: this.restarts, lag_s: this.lagS } }

  async stop() {
    this.stopped = true
    for (const t of this.timers) clearInterval(t)
    this.timers.clear()
    clearTimeout(this.retryTimer)
    const c = this.child
    if (!c) return
    await new Promise((resolve) => {
      const k = setTimeout(() => { try { c.kill('SIGKILL') } catch {} resolve() }, 5000)
      c.once('exit', () => { clearTimeout(k); resolve() })
      try { c.kill('SIGTERM') } catch { clearTimeout(k); resolve() }
    })
  }
}
