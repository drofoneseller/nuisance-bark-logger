// rbl daemon: capture from every configured source, heartbeat, lock, classifier worker, review page.
import os from 'node:os'
import fs from 'node:fs'
import { execFileSync } from 'node:child_process'
import { acquireLock, LockHeldError } from '../core/lock.mjs'
import { openDb, upsertDevice } from '../core/db.mjs'
import { ensureLayout } from '../core/home.mjs'
import { adoptOrphans } from '../capture/chunks.mjs'
import { CoverageTracker, summarize } from '../capture/coverage.mjs'
import { Runner } from '../capture/runner.mjs'
import { createRtspSource } from '../sources/rtsp.mjs'
import { WorkerSupervisor } from './supervisor.mjs'
import { startPruner } from './pruner.mjs'
import { startWeather } from './weather.mjs'
import { startUi, assertBindAllowed } from '../ui/server.mjs'

const sh = (cmd, args) => { try { return execFileSync(cmd, args, { encoding: 'utf8', timeout: 5000 }).split('\n')[0].trim() } catch { return null } }

export function versionsJson() {
  return JSON.stringify({ app: '0.1.0', node: process.version, ffmpeg: sh('ffmpeg', ['-version']), git: sh('git', ['rev-parse', '--short', 'HEAD']) })
}

export async function runDaemon({ layout, cfg, log, sourceFactory = ({ entry, layout }) => createRtspSource({ entry, layout, stallS: cfg.capture.stall_s }), now = Date.now, heartbeatMs = 10_000, port = null, installSignals = true, worker = true, prune = true }) {
  if (port !== null) assertBindAllowed({ ...cfg.review })  // refuse before touching the lock or the database
  ensureLayout(layout)
  let lock
  try { lock = acquireLock(layout.lock, { label: 'daemon' }) } catch (e) { if (e instanceof LockHeldError) { log.error('lock_held', { holder: e.info.pid }); throw e } throw e }
  const db = openDb(layout.db)
  const prev = db.prepare('SELECT * FROM runs ORDER BY id DESC LIMIT 1').get()
  if (prev && prev.ended_ms == null) db.prepare('UPDATE runs SET ended_ms = ?, end_reason = ? WHERE id = ?').run(prev.last_alive_ms, 'process_down', prev.id)
  const startMs = now()
  const runId = Number(db.prepare('INSERT INTO runs (started_ms, last_alive_ms, host, versions_json, config_json) VALUES (?, ?, ?, ?, ?)').run(startMs, startMs, os.hostname(), versionsJson(), JSON.stringify(cfg)).lastInsertRowid)
  await adoptOrphans({ db, mediaRoot: layout.mediaRoot, now, log })

  const state = { runners: [], trackers: [], started_ms: startMs }
  const sources = []
  const started = []
  for (const entry of cfg.sources.filter((e) => e.enabled !== false)) {
    const source = sourceFactory({ entry, layout, log })
    sources.push(source)
    const row = upsertDevice(db, { source: 'rtsp', sourceDeviceId: entry.id, name: entry.label })
    const tracker = new CoverageTracker(db, row.id, { now })
    tracker.begin(now(), 'not_listening', { reason: 'no_first_audio' }, prev ? prev.last_alive_ms : null)
    state.trackers.push(tracker)
    const runner = new Runner({ source, device: { id: entry.id, name: entry.label }, deviceRow: row, db, layout, cfg, runId, coverage: tracker, now, log })
    state.runners.push(runner)
    started.push(runner.run())
  }
  if (!sources.length) log.warn('no_sources', { message: 'no enabled source in config.json; nothing to record' })

  const hb = setInterval(() => {
    const t = now()
    db.prepare('UPDATE runs SET last_alive_ms = ? WHERE id = ?').run(t, runId)
    for (const tr of state.trackers) tr.touch(t)
  }, heartbeatMs)

  const status = () => {
    const t = now()
    return {
      state: 'running',
      started_ms: startMs, uptime_s: Math.round((t - startMs) / 1000), run_id: runId,
      devices: state.runners.map((r) => ({ device_id: r.deviceRow.id, last: r.state.last ?? null, coverage_last_hour: summarize(db, r.deviceRow.id, t - 3_600_000, t) })),
    }
  }
  const supervisor = worker ? new WorkerSupervisor({ db, layout, cfg, log, now }).start() : null
  const pruner = prune ? startPruner({ db, layout, cfg, log, now }) : null
  const weather = startWeather({ db, cfg, log, now })
  let ui = null
  if (port !== null) {
    ui = await startUi({ db, layout, cfg, now, port, getStatus: () => ({ ...status(), worker: supervisor?.status() ?? null }),
      ctl: {} })
    log.info('review_page', { bind: ui.bind, port: ui.port })
  }

  let stopping = false
  const shutdown = async (reason = 'stop') => {
    if (stopping) return; stopping = true
    clearInterval(hb)
    for (const r of state.runners) r.stop()
    await Promise.allSettled(started)
    const t = now()
    db.prepare('UPDATE runs SET ended_ms = ?, end_reason = ?, last_alive_ms = ? WHERE id = ?').run(t, reason, t, runId)
    for (const tr of state.trackers) tr.touch(t)
    pruner?.stop(); weather.stop(); await supervisor?.stop(); await ui?.close(); for (const src of sources) await src.close?.()
    lock.release(); db.close()
  }
  if (installSignals) for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => { shutdown(sig).then(() => process.exit(0)) })
  log.info('daemon_started', { run: runId, devices: state.runners.length })
  return { shutdown, status, db, done: Promise.allSettled(started), state }
}
