import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { tmpHome } from './helpers/tmp.mjs'
import { addDevice, addFile, addEpisode } from './helpers/episodes.mjs'
import { startUi } from '../src/ui/server.mjs'
import * as vc from '../src/voices/voices.mjs'

const T0 = Date.UTC(2026, 10, 11, 18, 0, 0)

// Two voices of 12 barks each in one confirmed episode with a real (synthetic) excerpt, one stray bark, and a rejected episode.
function fixture() {
  const t = tmpHome(); const dev = addDevice(t.db)
  const exAbs = path.join(t.layout.mediaRoot, 'excerpts/e.flac')
  fs.mkdirSync(path.dirname(exAbs), { recursive: true })
  execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'sine=frequency=500:duration=160', '-ar', '8000', '-ac', '1', exAbs])
  const win = { window_start_ms: T0 - 60_000, window_end_ms: T0 + 100_000, sample_rate: 8000 }
  const ex = addFile(t.db, t.layout, { kind: 'excerpt', rel: 'excerpts/e.flac', write: false, deviceId: dev.id, start: win.window_start_ms, end: win.window_end_ms, derivation: win })
  const ep = addEpisode(t.db, { deviceId: dev.id, start: T0, end: T0 + 40_000, status: 'confirmed', excerptId: ex })
  const rej = addEpisode(t.db, { deviceId: dev.id, start: T0 + 600_000, end: T0 + 640_000, status: 'rejected' })
  const det = (e, s) => Number(t.db.prepare(`INSERT INTO detections (device_id, source, media_start_s, media_end_s, start_ms, end_ms, peak_score, mean_score, hot_frames, model_sha256, threshold, episode_id)
    VALUES (?, 'local', 0, 40, ?, ?, 0.9, 0.5, 5, 'm', 0.3, ?)`).run(dev.id, s, s + 40_000, e).lastInsertRowid)
  const d1 = det(ep, T0), d2 = det(rej, T0 + 600_000)
  t.db.prepare("INSERT INTO voices (id, name, n_barks, created_ms, updated_ms) VALUES (1, NULL, 12, 1, 1), (2, 'small dog', 12, 1, 1)").run()
  const bark = (d, ms, v) => Number(t.db.prepare(`INSERT INTO bark_features (detection_id, device_id, onset_ms, dur_ms, usable, feature_version, feat, voice_id, voice_source, voice_conf, created_ms)
    VALUES (?, ?, ?, 200, 1, 1, ?, ?, 'auto', 0.8, 1)`).run(d, dev.id, ms, Buffer.alloc(76), v).lastInsertRowid)
  const barks = { a: [], b: [] }
  for (let i = 0; i < 12; i++) { barks.a.push(bark(d1, T0 + 1000 + i * 1500, 1)); barks.b.push(bark(d1, T0 + 1700 + i * 1500, 2)) }
  const stray = bark(d1, T0 + 30_000, null)
  const rejected = bark(d2, T0 + 601_000, 1)
  return { t, dev, ep, rej, barks, stray, rejected }
}

test('listVoices counts only barks of episodes that are not rejected and gives playable examples', () => {
  const f = fixture()
  try {
    const j = vc.listVoices(f.t.db)
    assert.equal(j.voices.length, 2)
    assert.equal(j.unassigned, 1); assert.equal(j.total_barks, 25)           // the rejected episode's bark is left out
    const v1 = j.voices.find((v) => v.id === 1)
    assert.equal(v1.n_episodes, 1); assert.equal(v1.examples.length, 5)
    assert.ok(v1.examples.every((x) => f.barks.a.includes(x.bark_id)))
  } finally { f.t.cleanup() }
})

test('name, merge, split-off: owner-assigned, ids kept, events logged', () => {
  const f = fixture()
  try {
    vc.renameVoice(f.t.db, 1, '  big dog, deep bark ')
    assert.equal(f.t.db.prepare('SELECT name FROM voices WHERE id = 1').get().name, 'big dog, deep bark')
    const s = vc.splitVoice(f.t.db, 1, f.barks.a.slice(0, 3).concat([f.barks.b[0]]))   // a bark of another voice is ignored
    assert.equal(s.moved, 3); assert.ok(s.new_voice > 2)
    assert.equal(f.t.db.prepare("SELECT COUNT(*) c FROM bark_features WHERE voice_id = ? AND voice_source = 'owner'").get(s.new_voice).c, 3)
    assert.throws(() => vc.splitVoice(f.t.db, 1, []), /at least one/)
    const m = vc.mergeVoices(f.t.db, s.new_voice, 2)
    assert.equal(m.moved, 3)
    const row = f.t.db.prepare('SELECT merged_into FROM voices WHERE id = ?').get(s.new_voice)
    assert.equal(row.merged_into, 2)
    assert.equal(vc.listVoices(f.t.db).voices.length, 2)                      // the merged voice is no longer listed
    assert.throws(() => vc.mergeVoices(f.t.db, 2, 2), /itself/)
    assert.throws(() => vc.mergeVoices(f.t.db, s.new_voice, 1), /no such voice/)
    assert.deepEqual(f.t.db.prepare('SELECT action FROM voice_events ORDER BY id').all().map((r) => r.action), ['rename', 'split', 'merge'])
  } finally { f.t.cleanup() }
})

test('API: list, name, a bark as WAV audio, merge; the episode detail says which voices were heard', async () => {
  const f = fixture()
  const ui = await startUi({ db: f.t.db, layout: f.t.layout, cfg: f.t.cfg, port: 0 })
  try {
    const base = `http://127.0.0.1:${ui.port}`
    const post = (p, body) => fetch(base + p, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
    const j = await (await fetch(base + '/api/voices')).json()
    assert.equal(j.voices.length, 2)
    assert.equal((await post('/api/voices/2/name', { name: 'small dog, high bark' })).status, 200)
    const a = await fetch(`${base}/api/barks/${f.barks.a[3]}/audio`)
    assert.equal(a.status, 200); assert.equal(a.headers.get('content-type'), 'audio/wav')
    const buf = Buffer.from(await a.arrayBuffer())
    assert.equal(buf.toString('latin1', 0, 4), 'RIFF'); assert.ok(buf.length > 44 + 16000 * 2 * 0.5)       // at least half a second of 16 kHz audio
    assert.equal((await fetch(`${base}/api/barks/999999/audio`)).status, 404)
    const d = await (await fetch(`${base}/api/episodes/${f.ep}`)).json()
    assert.deepEqual(d.voices.map((v) => [v.voice_id, v.name, v.barks]).sort((x, y) => (x[0] ?? 99) - (y[0] ?? 99)), [[1, null, 12], [2, 'small dog, high bark', 12], [null, null, 1]])
    assert.equal((await post('/api/voices/1/merge', { into: 2 })).status, 200)
    assert.equal((await post('/api/voices/1/merge', { into: 2 })).status, 404)            // already merged
    assert.equal((await post('/api/voices/2/merge', { into: 2 })).status, 400)
    assert.equal((await post('/api/voices/2/split', { bark_ids: [] })).status, 400)
  } finally { await ui.close(); f.t.cleanup() }
})
