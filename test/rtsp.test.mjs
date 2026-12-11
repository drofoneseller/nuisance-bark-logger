// RTSP source against a throwaway RTSP server on loopback (test/helpers/rtsp-server.mjs). Real ffmpeg, real FLAC.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { tmpHome } from './helpers/tmp.mjs'
import { startRtspServer } from './helpers/rtsp-server.mjs'
import { upsertDevice } from '../src/core/db.mjs'
import { parseConfig } from '../src/core/config.mjs'
import { writeSecret } from '../src/core/secrets.mjs'
import { makeLogger } from '../src/core/log.mjs'
import { CoverageTracker, checkTiling } from '../src/capture/coverage.mjs'
import { Runner } from '../src/capture/runner.mjs'
import { createRtspSource, testSource, startCapture, buildUrl, makeScrubber, ffmpegArgs, parseAudioLine } from '../src/sources/rtsp.mjs'

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const PW = "p@ss/w:rd#1 &x'!"      // not a real password; characters that need percent-encoding
const entryFor = (srv, extra = {}) => ({ id: 'front', kind: 'rtsp', label: 'Front', url: srv.url(), username: 'admin', enabled: true, ...extra })
const sampleRate = (f) => Number(execFileSync('ffprobe', ['-v', 'error', '-select_streams', 'a:0', '-show_entries', 'stream=sample_rate', '-of', 'csv=p=0', f], { encoding: 'utf8' }).trim())
const until = async (fn, ms, step = 50) => { const t0 = Date.now(); while (Date.now() - t0 < ms) { if (await fn()) return true; await sleep(step) } return false }

function cfgFor(over = {}) {
  return parseConfig({ capture: { chunk_seconds: 2, first_audio_timeout_s: 6, stall_s: 1, liveness_s: 2, backoff_s: [0.3], reconnect_after_audio_s: 0.3, flush_ms: 200, ...over } })
}

async function startRunner(t, entry, { cfg = cfgFor(), log } = {}) {
  writeSecret(t.layout, entry.id, PW)
  const dev = upsertDevice(t.db, { source: 'rtsp', sourceDeviceId: entry.id, name: entry.label })
  const runId = Number(t.db.prepare("INSERT INTO runs (started_ms,last_alive_ms,host,versions_json,config_json) VALUES (?,?, 'h','{}','{}')").run(Date.now(), Date.now()).lastInsertRowid)
  const cov = new CoverageTracker(t.db, dev.id)
  cov.begin(Date.now(), 'not_listening', { reason: 'no_first_audio' })
  const source = createRtspSource({ entry, layout: t.layout, stallS: cfg.capture.stall_s })
  const runner = new Runner({ source, device: { id: entry.id, name: entry.label }, deviceRow: dev, db: t.db, layout: t.layout, cfg, runId, coverage: cov, tickMs: 100, log })
  const done = runner.run()
  return { dev, cov, runner, done, stop: async () => { runner.stop(); await done; cov.touch() } }
}

test('buildUrl percent-encodes user and password; the scrubber removes every form of the password', () => {
  const u = buildUrl({ url: 'rtsp://192.0.2.10:554/live/0/MAIN', username: 'ad min' }, PW)
  assert.equal(u, 'rtsp://ad%20min:p%40ss%2Fw%3Ard%231%20%26x%27%21@192.0.2.10:554/live/0/MAIN')
  const scrub = makeScrubber(PW)
  for (const form of [PW, encodeURIComponent(PW), u]) assert.ok(!scrub(`failed ${form} end`).includes('p%40ss') && !scrub(`failed ${form} end`).includes('p@ss'), form)
  assert.equal(scrub('Error opening rtsp://admin:abc@192.0.2.10/x.'), 'Error opening rtsp://[redacted]@192.0.2.10/x.')
  assert.deepEqual(parseAudioLine('  Stream #0:0: Audio: pcm_alaw, 8000 Hz, mono, s16, 64 kb/s'), { codec: 'pcm_alaw', sampleRate: 8000, layout: 'mono' })
  const args = ffmpegArgs({ url: 'rtsp://x/y', dir: '/d', chunkSeconds: 60 })
  assert.ok(args.includes('-vn') && args.includes('tcp') && !args.includes('-ar'), 'audio only, TCP, native rate (no -ar)')
})

test('source test: codec, sample rate, level and continuity; Basic auth works with a password that needs encoding', async () => {
  const srv = await startRtspServer({ auth: { user: 'admin', pass: PW } })
  try {
    const r = await testSource({ entry: entryFor(srv), password: PW, seconds: 3 })
    assert.equal(r.ok, true, JSON.stringify(r))
    assert.equal(r.codec, 'pcm_mulaw'); assert.equal(r.sample_rate, 8000); assert.equal(r.layout, 'mono')
    assert.ok(Math.abs(r.audio_s - 3) < 0.3, `audio_s ${r.audio_s}`)
    assert.ok(Math.abs(r.rms_dbfs - -9.03) < 0.6, `rms ${r.rms_dbfs}`)   // 0.5 amplitude sine
    assert.ok(Math.abs(r.peak_dbfs - -6.0) < 0.6, `peak ${r.peak_dbfs}`)
    assert.equal(r.continuous, true); assert.ok(r.max_gap_s < 1)
    assert.ok(srv.seen.authorization.length >= 1 && srv.seen.authorization.every((a) => Buffer.from(a.slice(6), 'base64').toString() === `admin:${PW}`))
    const bad = await testSource({ entry: entryFor(srv), password: 'wrong', seconds: 2 })
    assert.equal(bad.ok, false)
    assert.ok(!JSON.stringify(bad).includes('wrong'), 'wrong password is not echoed')
  } finally { await srv.close() }
})

test('test reports a gap: a server that stops for 1.5 s is not continuous', async () => {
  const srv = await startRtspServer()
  try {
    setTimeout(() => srv.pause(), 800); setTimeout(() => srv.resume(), 2400)
    const r = await testSource({ entry: entryFor(srv), password: PW, seconds: 4 })
    assert.equal(r.ok, true)
    assert.ok(r.max_gap_s > 1.2, `max gap ${r.max_gap_s}`)
    assert.equal(r.continuous, false)
  } finally { await srv.close() }
})

test('chunks are written at the native 8 kHz with correct wall-clock times, registered as local', async () => {
  const t = tmpHome()
  const srv = await startRtspServer()
  try {
    const t0 = Date.now()
    const r = await startRunner(t, entryFor(srv))
    await until(() => t.db.prepare("SELECT COUNT(*) n FROM files WHERE kind='chunk_flac'").get().n >= 2, 12000)
    await r.stop()
    const t1 = Date.now()
    const rows = t.db.prepare("SELECT * FROM files WHERE kind='chunk_flac' ORDER BY chunk_index").all()
    assert.ok(rows.length >= 3, `chunks ${rows.length}`)
    for (const f of rows) {
      assert.equal(sampleRate(path.join(t.layout.mediaRoot, f.path)), 8000, 'stored at the stream rate, not upsampled')
      assert.equal(f.source, 'local'); assert.ok(f.span_end_ms > f.span_start_ms)
      assert.ok(f.span_start_ms >= t0 - 1000 && f.span_end_ms <= t1 + 1000, 'wall-clock times inside the test window')
    }
    for (let i = 1; i < rows.length; i++) assert.equal(rows[i - 1].span_end_ms, rows[i].span_start_ms, 'chunk end is the next start')
    assert.ok(Math.abs(rows[0].media_samples - 2 * 8000) < 800, `samples ${rows[0].media_samples}`)
    assert.ok(Math.abs((rows[0].span_end_ms - rows[0].span_start_ms) - 2000) < 700, 'chunk spans about chunk_seconds')
    const sess = t.db.prepare('SELECT * FROM sessions').get()
    assert.match(sess.codec, /pcm_mulaw 8000 Hz/); assert.equal(sess.close_reason, 'shutdown')
    assert.deepEqual(checkTiling(t.db, r.dev.id), [])
  } finally { await srv.close(); t.cleanup() }
})

test('reconnect with backoff after the server dies; the outage is a not_listening span; chunks continue', async () => {
  const t = tmpHome()
  let srv = await startRtspServer()
  const port = srv.port
  try {
    const r = await startRunner(t, entryFor(srv))
    assert.ok(await until(() => t.db.prepare("SELECT COUNT(*) n FROM files WHERE kind='chunk_flac'").get().n >= 1, 10000), 'first chunk')
    await srv.close()                                                     // the camera disappears
    assert.ok(await until(() => t.db.prepare("SELECT COUNT(*) n FROM sessions WHERE closed_ms IS NOT NULL").get().n >= 1, 8000), 'session 1 closed')
    await sleep(1500)                                                     // down for a while: failed attempts back off
    srv = await startRtspServer({ port })                                 // it comes back on the same address
    assert.ok(await until(() => t.db.prepare("SELECT COUNT(*) n FROM sessions WHERE first_audio_ms IS NOT NULL").get().n >= 2, 15000), 'second session with audio')
    await r.stop()
    const sess = t.db.prepare('SELECT * FROM sessions ORDER BY id').all()
    assert.ok(sess.length >= 3, `sessions ${sess.length} (one failed attempt at least)`)
    assert.ok(['ffmpeg_exit', 'stall'].includes(sess[0].close_reason), sess[0].close_reason)
    const reasons = t.db.prepare("SELECT DISTINCT reason FROM coverage_spans WHERE state = 'not_listening'").all().map((x) => x.reason)
    assert.ok(reasons.includes('ffmpeg_exit') || reasons.includes('stall'), String(reasons))
    assert.ok(t.db.prepare("SELECT COUNT(*) n FROM coverage_spans WHERE state = 'listening'").get().n >= 2, 'listening again after the outage')
    assert.deepEqual(checkTiling(t.db, r.dev.id), [])
    assert.ok(t.db.prepare("SELECT COUNT(*) n FROM files WHERE kind='chunk_flac'").get().n >= 2)
  } finally { await srv.close().catch(() => {}); t.cleanup() }
})

test('stall watchdog: a connection that stops delivering audio is killed and restarted', async () => {
  const t = tmpHome()
  const srv = await startRtspServer()
  try {
    const r = await startRunner(t, entryFor(srv))
    assert.ok(await until(() => t.db.prepare("SELECT COUNT(*) n FROM sessions WHERE first_audio_ms IS NOT NULL").get().n >= 1, 8000))
    const tPause = Date.now()
    srv.pause()                                                           // connection stays open, no audio bytes
    assert.ok(await until(() => t.db.prepare("SELECT COUNT(*) n FROM sessions WHERE close_reason = 'stall'").get().n >= 1, 8000), 'stall detected')
    assert.ok(Date.now() - tPause < 5000, 'within about stall_s plus a tick')
    srv.resume()
    assert.ok(await until(() => t.db.prepare("SELECT COUNT(*) n FROM sessions WHERE first_audio_ms IS NOT NULL").get().n >= 2, 10000), 'restarted and hearing audio again')
    await r.stop()
    assert.ok(t.db.prepare("SELECT COUNT(*) n FROM coverage_spans WHERE reason IN ('stall','no_audio')").get().n >= 1)
    assert.deepEqual(checkTiling(t.db, r.dev.id), [])
  } finally { await srv.close(); t.cleanup() }
})

test('the password never reaches the log, the database, the session rows or error text', async () => {
  const t = tmpHome()
  const srv = await startRtspServer({ auth: { user: 'admin', pass: PW } })
  const deadPort = (await (async () => { const s = await startRtspServer(); const p = s.port; await s.close(); return p })())
  try {
    const logFile = path.join(t.layout.logs, 'rtsp.jsonl')
    const log = makeLogger({ file: logFile })
    // A good session and a failing one (connection refused: ffmpeg prints the whole URL in its error).
    const good = await startRunner(t, entryFor(srv), { log })
    await until(() => t.db.prepare("SELECT COUNT(*) n FROM sessions WHERE first_audio_ms IS NOT NULL").get().n >= 1, 8000)
    await good.stop()
    const cap = startCapture({ entry: { id: 'x', url: `rtsp://127.0.0.1:${deadPort}/test`, username: 'admin' }, password: PW, maxSeconds: 1, ioTimeoutS: 2 })
    await cap.ended
    const info = JSON.stringify(cap.info())
    assert.match(info, /Connection refused|rtsp:\/\/\[redacted\]@/, 'ffmpeg did report the failure')
    // Text of everything: log file, whole database dump (sessions, files, runs, coverage), error info.
    const dump = JSON.stringify(['sessions', 'files', 'runs', 'coverage_spans', 'devices', 'alerts'].map((n) => t.db.prepare(`SELECT * FROM ${n}`).all()))
    const logText = fs.existsSync(logFile) ? fs.readFileSync(logFile, 'utf8') : ''
    for (const [name, text] of [['info', info], ['db', dump], ['log', logText]]) {
      for (const bad of [PW, encodeURIComponent(PW), 'p%40ss', 'p@ss/w']) assert.ok(!text.includes(bad), `${name} contains ${bad}`)
    }
    // And the config and secrets file are the only places it lives.
    const secretFile = path.join(t.layout.secretsDir, 'rtsp-front')
    assert.equal(fs.statSync(secretFile).mode & 0o777, 0o600)
  } finally { await srv.close(); t.cleanup() }
})

test('a missing password file is a clear, repeating no_password state, not a crash', async () => {
  const t = tmpHome()
  const srv = await startRtspServer()
  try {
    const entry = entryFor(srv, { id: 'back' })
    const dev = upsertDevice(t.db, { source: 'rtsp', sourceDeviceId: 'back', name: 'Back' })
    const runId = Number(t.db.prepare("INSERT INTO runs (started_ms,last_alive_ms,host,versions_json,config_json) VALUES (1,1,'h','{}','{}')").run().lastInsertRowid)
    const cov = new CoverageTracker(t.db, dev.id); cov.begin(Date.now(), 'not_listening', { reason: 'no_first_audio' })
    const cfg = cfgFor({ backoff_s: [0.1] })
    const runner = new Runner({ source: createRtspSource({ entry, layout: t.layout }), device: { id: 'back', name: 'Back' }, deviceRow: dev, db: t.db, layout: t.layout, cfg, runId, coverage: cov, tickMs: 50 })
    const p = runner.run(); await sleep(600); runner.stop(); await p
    const n = t.db.prepare("SELECT COUNT(*) n FROM sessions WHERE close_reason = 'no_password'").get().n
    assert.ok(n >= 2, `attempts ${n}`)
    assert.equal(srv.seen.requests.length, 0, 'the camera was never contacted without a password')
  } finally { await srv.close(); t.cleanup() }
})

test('daemon: starts one runner per enabled source, devices are rtsp, shutdown is clean', async () => {
  const { runDaemon } = await import('../src/daemon/main.mjs')
  const t = tmpHome()
  const srv = await startRtspServer()
  try {
    writeSecret(t.layout, 'front', PW)
    const cfg = parseConfig({ sources: [entryFor(srv), entryFor(srv, { id: 'off', enabled: false })], capture: { chunk_seconds: 2, stall_s: 2, liveness_s: 2, flush_ms: 200 }, worker: {} })
    t.db.close()
    const d = await runDaemon({ layout: t.layout, cfg, log: makeLogger({}), installSignals: false, worker: false, prune: false, heartbeatMs: 200 })
    assert.ok(await until(() => d.status().devices[0]?.coverage_last_hour?.listening > 500, 8000), 'listening')
    assert.equal(d.status().devices.length, 1)
    await d.shutdown('test')
    const { openDb } = await import('../src/core/db.mjs')
    const db = openDb(t.layout.db)
    assert.deepEqual(db.prepare('SELECT source, source_device_id FROM devices').all().map((r) => ({ ...r })), [{ source: 'rtsp', source_device_id: 'front' }])
    assert.equal(db.prepare('SELECT end_reason FROM runs').get().end_reason, 'test')
    db.close()
  } finally { await srv.close(); fs.rmSync(t.home, { recursive: true, force: true }) }
})

test('ffmpeg arguments: video is off unless asked for; when on, the stream is copied into MP4 files beside the audio', async () => {
  const { ffmpegArgs } = await import('../src/sources/rtsp.mjs')
  const plain = ffmpegArgs({ url: 'rtsp://h/x', dir: '/d' })
  assert.ok(!plain.includes('0:v:0') && !plain.some((a) => /video-/.test(a)))
  const withVideo = ffmpegArgs({ url: 'rtsp://h/x', dir: '/d', video: { dir: '/d', seconds: 60, tag: 'hvc1' } })
  const i = withVideo.indexOf('0:v:0')
  assert.ok(i > 0)
  assert.deepEqual(withVideo.slice(i + 1, i + 6), ['-an', '-c:v', 'copy', '-tag:v', 'hvc1'])
  assert.ok(withVideo.includes('/d/video-%06d.mp4') && withVideo.includes('/d/chunk-%06d.flac'))
  assert.equal(withVideo.at(-1), 'pipe:1')                       // the liveness pipe stays the last output
  assert.ok(!ffmpegArgs({ url: 'rtsp://h/x', dir: '/d', video: { dir: '/d', seconds: 60, tag: null } }).includes('-tag:v'))
})
