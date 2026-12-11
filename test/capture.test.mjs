import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { tmpHome } from './helpers/tmp.mjs'
import { upsertDevice } from '../src/core/db.mjs'
import { CoverageTracker, checkTiling, summarize } from '../src/capture/coverage.mjs'
import { Runner } from '../src/capture/runner.mjs'
import { ChunkWatcher, segmentOutputArgs, adoptOrphans } from '../src/capture/chunks.mjs'
import { parseConfig } from '../src/core/config.mjs'

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const fastCfg = () => parseConfig({ capture: { chunk_seconds: 1, first_audio_timeout_s: 0.25, liveness_s: 0.06, backoff_s: [0.01], reconnect_after_audio_s: 0.01, flush_ms: 5 } })

// A scripted source: each openSession consumes one step.
function fakeSource(script) {
  const src = {
    opens: 0,
    async openSession(dev, { onAudio }) {
      const step = script[this.opens++] ?? { type: 'idle' }
      if (step.type === 'error') throw step.err
      let resolveEnded, timer, stopped = false
      const ended = new Promise((r) => { resolveEnded = r })
      const finish = () => { clearInterval(timer); resolveEnded() }
      if (step.type === 'audio') {
        const t0 = Date.now()
        timer = setInterval(() => {
          const el = Date.now() - t0
          if (step.silentFrom && el > step.silentFrom) { if (el > step.silentFrom + (step.silentFor ?? 1e9)) finish(); return }
          if (el > step.ms) return finish()
          onAudio(Date.now())
        }, 10)
      }
      return { ended, stop() { stopped = true; finish() }, closeInfo: () => step.closeInfo ?? null, stats: () => ({}) }
    },
  }
  return src
}

async function runScript(t, script, { runMs } = {}) {
  const dev = upsertDevice(t.db, { sourceDeviceId: '1', name: 'cam' })
  const runId = Number(t.db.prepare("INSERT INTO runs (started_ms,last_alive_ms,host,versions_json,config_json) VALUES (?,?, 'h','{}','{}')").run(Date.now(), Date.now()).lastInsertRowid)
  const cov = new CoverageTracker(t.db, dev.id)
  cov.begin(Date.now(), 'not_listening', { reason: 'no_first_audio' })
  const source = fakeSource(script)
  const runner = new Runner({ source, device: { id: '1', name: 'cam' }, deviceRow: dev, db: t.db, layout: t.layout, cfg: fastCfg(), runId, coverage: cov, tickMs: 15, sleep: (ms, sig) => new Promise((r) => { const x = setTimeout(r, ms); sig?.addEventListener('abort', () => { clearTimeout(x); r() }) }) })
  const p = runner.run()
  await sleep(runMs)
  runner.stop(); await p
  cov.touch()
  return { dev, cov, source, runner }
}
const reasons = (t, dev) => t.db.prepare("SELECT reason FROM coverage_spans WHERE device_id = ? AND state = 'not_listening' ORDER BY id").all(dev.id).map((r) => r.reason)

test('coverage tracker: spans tile with no overlap and no hole', () => {
  const t = tmpHome()
  try {
    const d = upsertDevice(t.db, { sourceDeviceId: '1', name: 'c' })
    const c = new CoverageTracker(t.db, d.id)
    c.begin(1000, 'not_listening', { reason: 'no_first_audio' })
    c.transition(1500, 'listening'); c.touch(2500)
    c.transition(2600, 'silent', { verified: 0 }); c.transition(3000, 'listening')
    c.transition(4000, 'not_listening', { reason: 'stall' })
    c.transition(3500, 'not_listening', { reason: 'ffmpeg_exit' }) // clock going backwards is clamped
    assert.deepEqual(checkTiling(t.db, d.id), [])
    const s = summarize(t.db, d.id, 1000, 5000)
    assert.equal(s.total_ms, 4000)
    assert.equal(summarize(t.db, d.id, 0, 5000).total_ms, 4000, 'time before the first span is not counted')
    assert.ok(Math.abs(s.listening + s.silent + s.silent_unverified + s.not_listening - 4000) < 5000, 'sums are bounded')
  } finally { t.cleanup() }
})

test('restart after a stale heartbeat records process_down and tiles', () => {
  const t = tmpHome()
  try {
    const d = upsertDevice(t.db, { sourceDeviceId: '1', name: 'c' })
    const c1 = new CoverageTracker(t.db, d.id)
    c1.begin(1000, 'listening'); c1.touch(5000) // last heartbeat, then the process dies; row ends at 5000
    const c2 = new CoverageTracker(t.db, d.id)
    c2.begin(9000, 'not_listening', { reason: 'no_first_audio' }, 4000) // previous run's last_alive was 4000
    const spans = t.db.prepare('SELECT * FROM coverage_spans ORDER BY id').all()
    assert.deepEqual(spans.map((s) => [s.state, s.reason, s.start_ms, s.end_ms]), [['listening', null, 1000, 4000], ['not_listening', 'process_down', 4000, 9000], ['not_listening', 'no_first_audio', 9000, 9000]])
    assert.deepEqual(checkTiling(t.db, d.id), [])
  } finally { t.cleanup() }
})

test('scripted sessions: ended by the source, stall, no audio at all, silence in the middle; spans tile with the right reasons', async () => {
  const t = tmpHome()
  try {
    const { dev, source } = await runScript(t, [
      { type: 'audio', ms: 200, closeInfo: { reason: 'ffmpeg_exit' } },
      { type: 'audio', ms: 5000, silentFrom: 100, silentFor: 200, closeInfo: { reason: 'stall' } },   // audio, then silence, then the watchdog restarts it
      { type: 'idle' },                                                                              // never delivers audio -> no_first_audio
      { type: 'error', err: Object.assign(new Error('no password file'), { code: 'NO_SECRET' }) },
      { type: 'audio', ms: 100 },
    ], { runMs: 4000 })
    assert.deepEqual(checkTiling(t.db, dev.id), [])
    const sess = t.db.prepare('SELECT close_reason FROM sessions ORDER BY id').all().map((r) => r.close_reason)
    assert.deepEqual(sess.slice(0, 5), ['ffmpeg_exit', 'stall', 'no_first_audio', 'no_password', 'ended'])
    const rs = reasons(t, dev)
    for (const want of ['ffmpeg_exit', 'stall', 'no_audio', 'no_first_audio', 'no_password']) assert.ok(rs.includes(want), `missing reason ${want} in ${rs}`)
    assert.ok(source.opens >= 5)
    assert.equal(t.db.prepare("SELECT COUNT(*) n FROM coverage_spans WHERE state='silent'").get().n, 0, 'silence is never counted as listening')
  } finally { t.cleanup() }
})

test('a source that keeps failing is retried forever with the last backoff step (no session cap, no give-up)', async () => {
  const t = tmpHome()
  try {
    const { source } = await runScript(t, Array.from({ length: 50 }, () => ({ type: 'error', err: new Error('connection refused') })), { runMs: 400 })
    assert.ok(source.opens >= 10, `opens ${source.opens}`)
  } finally { t.cleanup() }
})

test('ffmpeg segment arguments produce chunks; the watcher registers them with wall-clock spans', async () => {
  const t = tmpHome()
  try {
    const dir = path.join(t.layout.media, '2026', '11', '11', '1', '1')
    fs.mkdirSync(dir, { recursive: true })
    const dev = upsertDevice(t.db, { sourceDeviceId: '1', name: 'cam' })
    const runId = Number(t.db.prepare("INSERT INTO runs (started_ms,last_alive_ms,host,versions_json,config_json) VALUES (1,1,'h','{}','{}')").run().lastInsertRowid)
    const sid = Number(t.db.prepare('INSERT INTO sessions (run_id, device_id, opened_ms) VALUES (?, ?, 1)').run(runId, dev.id).lastInsertRowid)
    const t0 = Date.now()
    execFileSync('ffmpeg', ['-v', 'error', '-re', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=5', '-ac', '1', '-ar', '16000', '-acodec', 'flac', ...segmentOutputArgs(dir, 2)])
    const t1 = Date.now()
    assert.deepEqual(fs.readdirSync(dir).sort(), ['chunk-000000.flac', 'chunk-000001.flac', 'chunk-000002.flac'])
    const w = new ChunkWatcher({ dir, db: t.db, mediaRoot: t.layout.mediaRoot, deviceId: dev.id, sessionId: sid, quietMs: 100 })
    await w.flush()
    assert.equal(t.db.prepare("SELECT COUNT(*) n FROM files WHERE kind='chunk_flac'").get().n, 2, 'last chunk stays open until final')
    await w.flush({ final: true, endMs: t1 })
    const rows = t.db.prepare("SELECT * FROM files WHERE kind='chunk_flac' ORDER BY chunk_index").all()
    assert.equal(rows.length, 3)
    for (const r of rows) { assert.ok(r.span_end_ms >= r.span_start_ms); assert.ok(r.sha256.length === 64); assert.ok(r.span_start_ms >= t0 - 1000) }
    assert.equal(rows[0].span_end_ms, rows[1].span_start_ms, 'chunk end is the next chunk start')
    assert.ok(Math.abs(rows[0].media_samples - 2 * 16000) < 1000, `samples ${rows[0].media_samples}`)
    // a second watcher (after a crash) adopts nothing twice
    assert.equal(await adoptOrphans({ db: t.db, mediaRoot: t.layout.mediaRoot }), 0)
  } finally { t.cleanup() }
})

test('a chunk still being written is not registered until it is quiet (hash matches the final bytes)', async () => {
  const t = tmpHome()
  try {
    const dir = path.join(t.layout.media, '2026', '11', '11', '1', '3')
    fs.mkdirSync(dir, { recursive: true })
    const dev = upsertDevice(t.db, { sourceDeviceId: '1', name: 'cam' })
    const runId = Number(t.db.prepare("INSERT INTO runs (started_ms,last_alive_ms,host,versions_json,config_json) VALUES (1,1,'h','{}','{}')").run().lastInsertRowid)
    const sid = Number(t.db.prepare('INSERT INTO sessions (run_id, device_id, opened_ms) VALUES (?, ?, 1)').run(runId, dev.id).lastInsertRowid)
    const file = path.join(dir, 'chunk-000000.flac')
    const fd = fs.openSync(file, 'w')
    const writer = setInterval(() => fs.writeSync(fd, Buffer.alloc(1000, 7)), 50)
    setTimeout(() => { clearInterval(writer); fs.closeSync(fd) }, 700) // "ffmpeg" keeps writing after the session ended
    const w = new ChunkWatcher({ dir, db: t.db, mediaRoot: t.layout.mediaRoot, deviceId: dev.id, sessionId: sid, quietMs: 250 })
    // a second case: a writer that stays silent for longer than quietMs but still holds the file open
    const file2 = path.join(dir, 'chunk-000001.flac'); const fd2 = fs.openSync(file2, 'w')
    setTimeout(() => { fs.writeSync(fd2, Buffer.alloc(500, 1)); fs.closeSync(fd2) }, 1200)
    await w.flush({ final: true })
    assert.equal(t.db.prepare("SELECT COUNT(*) n FROM files WHERE kind='chunk_flac'").get().n, 2)
    const r2 = t.db.prepare("SELECT * FROM files WHERE path LIKE '%000001%'").get()
    assert.equal(r2.bytes, 500, 'an open-but-quiet file is not registered until closed')
    const row = t.db.prepare("SELECT * FROM files WHERE kind='chunk_flac'").get()
    assert.ok(row, 'registered after it went quiet')
    const { sha256File } = await import('../src/core/files.mjs')
    assert.equal(row.sha256, await sha256File(file)); assert.equal(row.bytes, fs.statSync(file).size)
  } finally { t.cleanup() }
})

test('orphan chunks left by a crash are adopted and registered', async () => {
  const t = tmpHome()
  try {
    const dir = path.join(t.layout.media, '2026', '11', '11', '7', '9')
    fs.mkdirSync(dir, { recursive: true })
    execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'sine=duration=1', '-ac', '1', '-ar', '16000', path.join(dir, 'chunk-000000.flac')])
    assert.equal(await adoptOrphans({ db: t.db, mediaRoot: t.layout.mediaRoot }), 1)
    assert.equal(t.db.prepare("SELECT COUNT(*) n FROM files WHERE kind='chunk_flac'").get().n, 1)
  } finally { t.cleanup() }
})
