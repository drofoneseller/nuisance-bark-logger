import test from 'node:test'
import assert from 'node:assert/strict'
import { tmpHome } from './helpers/tmp.mjs'
import { addDevice, addFile, addEpisode } from './helpers/episodes.mjs'
import { startUi, assertBindAllowed, hashPassword, checkPassword } from '../src/ui/server.mjs'
import { parseConfig } from '../src/core/config.mjs'

const T0 = Date.UTC(2026, 10, 11, 18, 0, 0)

function fixture({ durS = 100 } = {}) {
  const t = tmpHome()
  const dev = addDevice(t.db)
  const start = T0 + 60_000, end = start + durS * 1000
  const win = { window_start_ms: start - 60_000, window_end_ms: end + 60_000, episode_id: 1, audio_source: 'live' }
  const flac = Buffer.from('fLaC' + 'x'.repeat(996))
  const ex = addFile(t.db, t.layout, { kind: 'excerpt', rel: 'excerpts/2026/11/11/ep.flac', bytes: flac, deviceId: dev.id, start: win.window_start_ms, end: win.window_end_ms, derivation: win })
  addFile(t.db, t.layout, { kind: 'spectrogram', rel: 'excerpts/2026/11/11/ep.png', bytes: 'png', deviceId: dev.id, start: win.window_start_ms, end: win.window_end_ms, derivedFrom: [ex] })
  const chunk = addFile(t.db, t.layout, { rel: 'media/2026/11/11/1/1/chunk-000001.flac', deviceId: dev.id, start: start - 30_000, end: end + 30_000, sha: 'chunkhash' })
  const ep = addEpisode(t.db, { deviceId: dev.id, start, end, excerptId: ex })
  t.db.prepare('INSERT INTO chunk_progress (file_id, classified_ms, frames, hot_frames) VALUES (?, 1, 1, 1)').run(chunk)
  return { t, dev, ep, ex, chunk, start, end, offset: 60 }
}
const post = (base, p, body, headers = {}) => fetch(base + p, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) })

test('the review page binds to 127.0.0.1 by default and serves status, list and files with ranges', async () => {
  const f = fixture()
  const ui = await startUi({ db: f.t.db, layout: f.t.layout, cfg: f.t.cfg, port: 0 })
  try {
    assert.equal(f.t.cfg.review.bind, '127.0.0.1')
    assert.equal(f.t.cfg.review.port, 8765)
    assert.equal(ui.server.address().address, '127.0.0.1')
    const base = `http://127.0.0.1:${ui.port}`
    const list = await (await fetch(base + '/api/episodes?status=pending')).json()
    assert.equal(list.episodes.length, 1); assert.equal(list.counts.pending, 1)
    assert.equal((await fetch(base + '/')).status, 200)
    const r = await fetch(`${base}/api/episodes/${f.ep}/audio`, { headers: { range: 'bytes=0-3' } })
    assert.equal(r.status, 206); assert.equal(await r.text(), 'fLaC'); assert.match(r.headers.get('content-range'), /^bytes 0-3\/1000$/)
    assert.equal((await fetch(`${base}/api/episodes/${f.ep}/spectrogram.png`)).status, 200)
    // chunks are not served; a wrong Host header is refused
    assert.equal((await fetch(`${base}/api/files/${f.chunk}`)).status, 404)
    const bad = await new Promise((resolve) => { import('node:http').then(({ default: http }) => http.get({ host: '127.0.0.1', port: ui.port, path: '/api/status', headers: { host: 'evil.example' } }, (res) => { resolve(res.statusCode); res.resume() })) })
    assert.equal(bad, 403)
    // JSON only for POST
    const nj = await fetch(`${base}/api/episodes/${f.ep}/review`, { method: 'POST', headers: { 'content-type': 'text/plain' }, body: '{}' })
    assert.equal(nj.status, 415)
  } finally { await ui.close(); f.t.cleanup() }
})

test('a non-loopback bind without a password refuses to start; with one it requires login and CSRF', async () => {
  const f = fixture()
  try {
    assert.throws(() => assertBindAllowed({ bind: '0.0.0.0', password_hash: null }), /without a password/)
    await assert.rejects(startUi({ db: f.t.db, layout: f.t.layout, cfg: f.t.cfg, port: 0, bind: '0.0.0.0' }), /without a password/)
    assert.doesNotThrow(() => assertBindAllowed({ bind: '127.0.0.1', password_hash: null }))
    const cfg = parseConfig({ review: { password_hash: hashPassword('correct horse battery') } })
    assert.ok(checkPassword('correct horse battery', cfg.review.password_hash)); assert.ok(!checkPassword('nope', cfg.review.password_hash))
    const ui = await startUi({ db: f.t.db, layout: f.t.layout, cfg, port: 0, bind: '0.0.0.0' })
    try {
      const base = `http://127.0.0.1:${ui.port}`
      assert.equal((await fetch(base + '/api/episodes')).status, 401)
      assert.equal((await post(base, '/api/login', { password: 'wrong' })).status, 401)
      const ok = await post(base, '/api/login', { password: 'correct horse battery' })
      assert.equal(ok.status, 200)
      const cookie = ok.headers.get('set-cookie').split(';')[0]; const { csrf } = await ok.json()
      assert.equal((await fetch(base + '/api/episodes', { headers: { cookie } })).status, 200)
      assert.equal((await post(base, `/api/episodes/${f.ep}/review`, { decision: 'unsure' }, { cookie })).status, 403)
      assert.equal((await post(base, `/api/episodes/${f.ep}/review`, { decision: 'unsure' }, { cookie, 'x-csrf-token': csrf })).status, 200)
    } finally { await ui.close() }
  } finally { f.t.cleanup() }
})

test('review: no minimum listening time, played seconds are recorded; every decision adds a row with a hash snapshot; the latest sets the status', async () => {
  const f = fixture({ durS: 100 })
  const ui = await startUi({ db: f.t.db, layout: f.t.layout, cfg: f.t.cfg, port: 0, now: () => 5_000_000 })
  const base = `http://127.0.0.1:${ui.port}`, url = `/api/episodes/${f.ep}/review`
  try {
    const off = f.offset
    // overlapping ranges are not double counted, and time played outside the episode does not count
    let r = await post(base, url, { decision: 'confirm', played: [[0, 59], [off, off + 20], [off + 15, off + 31]], note: 'barking' })
    assert.equal(r.status, 200)
    let row = f.t.db.prepare('SELECT * FROM reviews').get()
    assert.equal(row.decision, 'confirm'); assert.ok(Math.abs(row.played_s - 31) < 1e-6); assert.equal(row.note, 'barking')
    const snap = JSON.parse(row.snapshot_json)
    assert.equal(snap.excerpt.id, f.ex); assert.match(snap.excerpt.sha256, /^sha-/); assert.deepEqual(snap.chunks, [{ id: f.chunk, sha256: 'chunkhash' }])
    assert.equal(snap.episode.id, f.ep)
    assert.equal(f.t.db.prepare('SELECT status FROM episodes WHERE id = ?').get(f.ep).status, 'confirmed')
    // changing the decision adds a row; the latest wins; rows are append-only
    assert.equal((await post(base, url, { decision: 'reject', note: 'changed my mind' })).status, 200)
    assert.equal(f.t.db.prepare('SELECT COUNT(*) c FROM reviews').get().c, 2)
    assert.equal(f.t.db.prepare('SELECT status FROM episodes WHERE id = ?').get(f.ep).status, 'rejected')
    assert.throws(() => f.t.db.prepare("UPDATE reviews SET decision = 'confirm'").run(), /append-only/)
    assert.throws(() => f.t.db.prepare('DELETE FROM reviews').run(), /append-only/)
    // validation
    assert.equal((await post(base, url, { decision: 'maybe' })).status, 400)
    assert.equal((await post(base, url, { decision: 'unsure', played: [[5, 2]] })).status, 400)
    assert.equal((await post(base, '/api/episodes/9999/review', { decision: 'unsure' })).status, 404)
  } finally { await ui.close(); f.t.cleanup() }
})

test('review: confirming without playing anything is allowed; open episodes cannot be reviewed; no audio means no confirm', async () => {
  const f = fixture({ durS: 10 })
  const ui = await startUi({ db: f.t.db, layout: f.t.layout, cfg: f.t.cfg, port: 0 })
  const base = `http://127.0.0.1:${ui.port}`
  try {
    const r = await post(base, `/api/episodes/${f.ep}/review`, { decision: 'confirm' })
    assert.equal(r.status, 200); assert.equal((await r.json()).played_s, 0)
    const open = addEpisode(f.t.db, { deviceId: f.dev.id, start: T0 + 900_000, end: T0 + 920_000, status: 'open' })
    assert.equal((await post(base, `/api/episodes/${open}/review`, { decision: 'reject' })).status, 409)
    const noAudio = addEpisode(f.t.db, { deviceId: f.dev.id, start: T0 + 2_000_000, end: T0 + 2_020_000 })
    assert.equal((await post(base, `/api/episodes/${noAudio}/review`, { decision: 'confirm', played: [[0, 99]] })).status, 409)
    assert.equal((await post(base, `/api/episodes/${noAudio}/review`, { decision: 'unsure' })).status, 200)
  } finally { await ui.close(); f.t.cleanup() }
})

test('statistics: everything detected counts unreviewed episodes, confirmed only does not, rejected never counts', async () => {
  const f = fixture({ durS: 100 })
  const rej = addEpisode(f.t.db, { deviceId: f.dev.id, start: T0 + 1_000_000, end: T0 + 1_030_000, status: 'rejected' })
  const ui = await startUi({ db: f.t.db, layout: f.t.layout, cfg: f.t.cfg, port: 0, now: () => T0 + 3 * 3_600_000 })
  const base = `http://127.0.0.1:${ui.port}`
  try {
    const d = await (await fetch(base + '/api/stats?days=7')).json()
    assert.equal(d.mode, 'detected'); assert.equal(d.summary.episodes, 1); assert.equal(d.summary.active_ms, 100_000)
    assert.equal(d.period.from_day, d.period.to_day)   // days before the first record are not shown
    assert.equal(d.days.length, 1); assert.equal(d.days[0].episodes, 1)
    assert.equal(d.top.length, 1); assert.equal(d.top[0].status, 'pending_review'); assert.ok(d.top[0].id !== rej)
    assert.ok(Math.abs(d.hours_min.reduce((a, b) => a + b, 0) - 100 / 60) < 1e-6)
    assert.match(d.svg.hours, /^<svg/); assert.match(d.svg.heatmap, /^<svg/)
    const c = await (await fetch(base + '/api/stats?days=7&mode=confirmed')).json()
    assert.equal(c.mode, 'confirmed'); assert.equal(c.summary.episodes, 0); assert.equal(c.counts.pending, 1); assert.equal(c.counts.rejected, 1)
    f.t.db.prepare("UPDATE episodes SET status = 'confirmed' WHERE id = ?").run(f.ep)
    assert.equal((await (await fetch(base + '/api/stats?mode=confirmed')).json()).summary.episodes, 1)
    assert.equal((await fetch(base + '/api/stats?days=nonsense')).status, 200)
  } finally { await ui.close(); f.t.cleanup() }
})

test('coverage endpoint clips spans to the local day', async () => {
  const f = fixture()
  const ui = await startUi({ db: f.t.db, layout: f.t.layout, cfg: f.t.cfg, port: 0 })
  try {
    f.t.db.prepare("INSERT INTO coverage_spans (device_id, start_ms, end_ms, state) VALUES (?, ?, ?, 'listening')").run(f.dev.id, T0 - 3_600_000, T0 + 3_600_000)
    const j = await (await fetch(`http://127.0.0.1:${ui.port}/api/coverage?day=2026-11-11`)).json()
    assert.equal(j.to_ms - j.from_ms, 86_400_000)   // no DST change on 11 Nov
    assert.equal(j.spans.length, 1); assert.ok(j.spans[0].start_ms >= j.from_ms)
    const dst = await (await fetch(`http://127.0.0.1:${ui.port}/api/coverage?day=2026-11-01`)).json()
    assert.equal(dst.to_ms - dst.from_ms, 25 * 3_600_000)   // the day the clocks go back
  } finally { await ui.close(); f.t.cleanup() }
})
