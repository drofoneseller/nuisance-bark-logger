import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { tmpHome } from './helpers/tmp.mjs'
import { addDevice, addFile } from './helpers/episodes.mjs'
import { WorkerSupervisor } from '../src/daemon/supervisor.mjs'

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

function fakeSpawn() {
  const children = []
  const spawn = () => { const c = new EventEmitter(); c.stderr = new EventEmitter(); c.pid = 1000 + children.length; c.kill = () => { setImmediate(() => c.emit('exit', 0, null)) }; children.push(c); return c }
  return { spawn, children }
}

test('restarts the worker with backoff and raises (then resolves) a crash-loop alert', async () => {
  const t = tmpHome(); const f = fakeSpawn(); let clock = 1_000_000
  const sup = new WorkerSupervisor({ db: t.db, layout: t.layout, cfg: t.cfg, spawn: f.spawn, command: ['python', []], backoffMs: [5, 5, 5], loopLimit: 3, healthyMs: 50_000, now: () => clock })
  try {
    sup.start()
    for (let i = 0; i < 3; i++) { await sleep(30); f.children.at(-1).emit('exit', 1, null) }
    await sleep(30)
    assert.ok(f.children.length >= 4, 'restarted each time')
    assert.equal(sup.status().state, 'crash_loop')
    const a = t.db.prepare("SELECT * FROM alerts WHERE key = 'worker_crash_loop'").get()
    assert.ok(a && a.resolved_ms === null)
    // a long healthy run resolves it
    clock += 100_000; f.children.at(-1).emit('exit', 1, null); await sleep(30)
    assert.equal(sup.status().state, 'running')
    assert.ok(t.db.prepare("SELECT resolved_ms FROM alerts WHERE key = 'worker_crash_loop'").get().resolved_ms)
  } finally { await sup.stop(); t.cleanup() }
})

test('raises a worker_behind state when unclassified chunks are more than 30 minutes old, and clears it', async () => {
  const t = tmpHome(); const dev = addDevice(t.db); const f = fakeSpawn(); let clock = 10_000_000
  const sup = new WorkerSupervisor({ db: t.db, layout: t.layout, cfg: t.cfg, spawn: f.spawn, command: ['python', []], now: () => clock })
  try {
    const id = addFile(t.db, t.layout, { rel: 'media/c1.flac', deviceId: dev.id, start: clock - 3_600_000, end: clock - 3_540_000 })
    assert.equal(sup.checkLag(), 3540)
    assert.ok(t.db.prepare("SELECT 1 FROM alerts WHERE key = 'worker_behind' AND resolved_ms IS NULL").get())
    t.db.prepare('INSERT INTO chunk_progress (file_id, classified_ms, frames, hot_frames) VALUES (?, 1, 0, 0)').run(id)
    assert.equal(sup.checkLag(), 0)
    assert.ok(!t.db.prepare("SELECT 1 FROM alerts WHERE key = 'worker_behind' AND resolved_ms IS NULL").get())
  } finally { await sup.stop(); t.cleanup() }
})
