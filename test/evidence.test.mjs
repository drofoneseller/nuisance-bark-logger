import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { tmpHome } from './helpers/tmp.mjs'
import { addDevice, addFile, addEpisode } from './helpers/episodes.mjs'
import { buildManifest, writeManifest, verifyManifest, manifestHash, canonical } from '../src/evidence/manifest.mjs'
import { applyPrune } from '../src/daemon/pruner.mjs'
import { periodFromArgs } from '../src/report/period.mjs'

const H = 3_600_000, DAY = 86_400_000
const NOW = Date.UTC(2026, 10, 20, 18, 0, 0)
const sha = (s) => crypto.createHash('sha256').update(s).digest('hex')

// A confirmed episode with real files (chunks, excerpt, spectrogram), a pending one, and an old unrelated chunk.
function build() {
  const t = tmpHome(); const dev = addDevice(t.db)
  const f = (rel, body, o) => addFile(t.db, t.layout, { rel, bytes: body, sha: sha(body), deviceId: dev.id, ...o })
  const s = NOW - 30 * H
  const c1 = f('media/c1.flac', 'chunk-one', { start: s, end: s + 60_000 }), c2 = f('media/c2.flac', 'chunk-two', { start: s + 60_000, end: s + 120_000 })
  const old = f('media/old.flac', 'chunk-old', { start: NOW - 100 * H, end: NOW - 100 * H + 60_000 })
  for (const id of [c1, c2, old]) t.db.prepare('INSERT INTO chunk_progress (file_id, classified_ms, frames, hot_frames) VALUES (?, 1, 1, 1)').run(id)
  t.db.prepare("UPDATE devices SET source_device_id = 'yard' WHERE id = ?").run(dev.id)
  const eid = addEpisode(t.db, { deviceId: dev.id, start: s + 30_000, end: s + 90_000, status: 'confirmed' })
  const ex = f('excerpts/e.flac', 'excerpt-bytes', { kind: 'excerpt', start: s, end: s + 120_000, derivation: { episode_id: eid }, retention: 'pinned' })
  const sp = f('excerpts/e.png', 'png-bytes', { kind: 'spectrogram', start: s, end: s + 120_000, derivation: { episode_id: eid }, derivedFrom: [ex], retention: 'pinned' })
  t.db.prepare('UPDATE episodes SET excerpt_file_id = ? WHERE id = ?').run(ex, eid)
  t.db.prepare("INSERT INTO reviews (episode_id, decision, reviewer, decided_ms, played_json, played_s, ui_version, snapshot_json) VALUES (?, 'confirm', 'owner', ?, '[]', 60, '1', '{}')").run(eid, NOW - 20 * H)
  const pend = addEpisode(t.db, { deviceId: dev.id, start: s + 3 * H, end: s + 3 * H + 60_000, status: 'pending_review' })
  const period = { fromDay: '2026-11-18', toDay: '2026-11-20', fromMs: NOW - 3 * DAY, toMs: NOW + DAY }
  return { t, dev, eid, pend, ids: { c1, c2, old, ex, sp }, period }
}

test('canonical JSON sorts keys and the hash ignores its own field', () => {
  assert.equal(canonical({ b: 1, a: [2, { d: null, c: 'x' }] }), '{"a":[2,{"c":"x","d":null}],"b":1}')
  const m = { a: 1, b: [1, 2] }
  const h = manifestHash(m)
  assert.equal(manifestHash({ ...m, manifest_sha256: 'whatever' }), h)
  assert.notEqual(manifestHash({ a: 2, b: [1, 2] }), h)
})

test('manifest lists confirmed episodes only, with files, hashes, sizes, source, software and its own hash', async () => {
  const b = build()
  try {
    const m = await buildManifest({ db: b.t.db, layout: b.t.layout, cfg: b.t.cfg, period: b.period, now: NOW })
    assert.equal(m.episodes.length, 1)
    const e = m.episodes[0]
    assert.equal(e.id, b.eid); assert.equal(e.source_id, 'yard'); assert.equal(e.review.decision, 'confirm')
    assert.deepEqual(e.files.map((f) => f.role), ['chunk', 'chunk', 'excerpt', 'spectrogram'])
    for (const f of e.files) { assert.match(f.sha256, /^[0-9a-f]{64}$/); assert.ok(f.bytes > 0); assert.equal(f.integrity_at_build, 'ok') }
    assert.equal(e.files[0].sha256, sha('chunk-one')); assert.equal(e.files[0].bytes, 9)
    assert.equal(m.counts.files, 4); assert.equal(m.counts.problems_at_build, 0)
    assert.equal(m.timezone, 'America/Denver'); assert.ok(m.software.name); assert.equal(m.manifest_sha256, manifestHash(m))
    assert.match(e.start_local, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d$/)
  } finally { b.t.cleanup() }
})

test('verify: passes, then reports a changed file, a missing file and a changed manifest', async () => {
  const b = build()
  try {
    const m = await buildManifest({ db: b.t.db, layout: b.t.layout, cfg: b.t.cfg, period: b.period, now: NOW })
    const dir = path.join(b.t.home, 'out'); const file = writeManifest(m, dir)
    assert.match(fs.readFileSync(path.join(dir, 'SHA256SUMS'), 'utf8'), new RegExp(`^${sha('chunk-one')}  media/c1.flac$`, 'm'))
    let r = await verifyManifest(file, { root: b.t.layout.mediaRoot })
    assert.ok(r.ok && r.manifestOk && r.checked === 4, JSON.stringify(r.problems))
    // change one file (same length), delete another
    fs.chmodSync(path.join(b.t.layout.mediaRoot, 'media/c1.flac'), 0o644); fs.writeFileSync(path.join(b.t.layout.mediaRoot, 'media/c1.flac'), 'chunk-ONE')
    fs.unlinkSync(path.join(b.t.layout.mediaRoot, 'excerpts/e.png'))
    r = await verifyManifest(file, { root: b.t.layout.mediaRoot })
    assert.equal(r.ok, false)
    assert.deepEqual(r.problems.map((p) => [p.path, p.problem]).sort(), [['excerpts/e.png', 'missing'], ['media/c1.flac', 'SHA-256 differs']])
    // edit the manifest itself
    const j = JSON.parse(fs.readFileSync(file, 'utf8')); j.episodes[0].barks_est = 999; fs.writeFileSync(file, JSON.stringify(j))
    r = await verifyManifest(file, { root: b.t.layout.mediaRoot })
    assert.equal(r.manifestOk, false); assert.ok(r.problems.some((p) => /manifest hash/.test(p.problem)))
    // a path that escapes the media folder is refused
    j.episodes[0].files[0].path = '../outside'; j.manifest_sha256 = manifestHash(j); fs.writeFileSync(file, JSON.stringify(j))
    r = await verifyManifest(file, { root: b.t.layout.mediaRoot })
    assert.ok(r.problems.some((p) => /leaves the media folder/.test(p.problem)))
  } finally { b.t.cleanup() }
})

test('a missing file at build time is recorded, not hidden', async () => {
  const b = build()
  try {
    fs.unlinkSync(path.join(b.t.layout.mediaRoot, 'media/c2.flac'))
    const m = await buildManifest({ db: b.t.db, layout: b.t.layout, cfg: b.t.cfg, period: b.period, now: NOW })
    assert.equal(m.counts.problems_at_build, 1)
    assert.equal(m.episodes[0].files.find((f) => f.path === 'media/c2.flac').integrity_at_build, 'missing')
  } finally { b.t.cleanup() }
})

// ---- where the pruner and pinned evidence meet ----

test('prune: a confirmed episode keeps chunks, excerpt and spectrogram however old; the rest of the buffer goes; the manifest still verifies', async () => {
  const b = build()
  try {
    const m = await buildManifest({ db: b.t.db, layout: b.t.layout, cfg: b.t.cfg, period: b.period, now: NOW })
    const file = writeManifest(m, path.join(b.t.home, 'out'))
    const far = NOW + 3650 * DAY
    const r = applyPrune(b.t.db, b.t.layout, b.t.cfg, { now: far })
    assert.ok(r.deletes.some((d) => d.path === 'media/old.flac'))                       // ordinary buffer audio expires
    for (const p of ['media/c1.flac', 'media/c2.flac', 'excerpts/e.flac', 'excerpts/e.png']) {
      assert.ok(fs.existsSync(path.join(b.t.layout.mediaRoot, p)), p)
      assert.equal(b.t.db.prepare('SELECT retention, deleted_ms FROM files WHERE path = ?').get(p).deleted_ms, null)
      assert.equal(b.t.db.prepare('SELECT retention FROM files WHERE path = ?').get(p).retention, 'evidence', p)
    }
    assert.ok(!fs.existsSync(path.join(b.t.layout.mediaRoot, 'media/old.flac')))
    const v = await verifyManifest(file, { root: b.t.layout.mediaRoot })
    assert.ok(v.ok, JSON.stringify(v.problems))
    assert.equal(applyPrune(b.t.db, b.t.layout, b.t.cfg, { now: far }).removed, 0)     // idempotent
  } finally { b.t.cleanup() }
})

test('prune: evidence is never downgraded or deleted even if the episode is later rejected; its row stays', () => {
  const b = build()
  try {
    applyPrune(b.t.db, b.t.layout, b.t.cfg, { now: NOW })
    b.t.db.prepare("UPDATE episodes SET status = 'rejected' WHERE id = ?").run(b.eid)
    b.t.db.prepare("INSERT INTO reviews (episode_id, decision, reviewer, decided_ms, played_json, played_s, ui_version, snapshot_json) VALUES (?, 'reject', 'owner', ?, '[]', 0, '1', '{}')").run(b.eid, NOW)
    const r = applyPrune(b.t.db, b.t.layout, b.t.cfg, { now: NOW + 365 * DAY })
    assert.ok(!r.deletes.some((d) => /^(media\/c[12]|excerpts\/e)/.test(d.path)), JSON.stringify(r.deletes))
    assert.ok(fs.existsSync(path.join(b.t.layout.mediaRoot, 'excerpts/e.flac')))
  } finally { b.t.cleanup() }
})

test('prune: pending episode audio is pinned but not evidence; its excerpt is not touched', () => {
  const b = build()
  try {
    const ex2 = addFile(b.t.db, b.t.layout, { kind: 'excerpt', rel: 'excerpts/p.flac', deviceId: b.dev.id, start: 1, end: 2, derivation: { episode_id: b.pend }, retention: 'pinned' })
    // expiry of unreviewed episodes (retention.unreviewed_days) is switched off here; pruner.test.mjs covers it
    const cfg = { ...b.t.cfg, retention: { ...b.t.cfg.retention, unreviewed_days: 0 } }
    const r = applyPrune(b.t.db, b.t.layout, cfg, { now: NOW + 365 * DAY })
    assert.equal(b.t.db.prepare('SELECT retention, deleted_ms FROM files WHERE id = ?').get(ex2).retention, 'pinned')
    assert.ok(!r.deletes.some((d) => d.path === 'excerpts/p.flac'))
  } finally { b.t.cleanup() }
})

test('period parsing: local dates, both days included, DST-safe length', () => {
  const p = periodFromArgs({ from: '2026-11-01', to: '2026-11-01' }, 'America/Denver')
  assert.equal(p.toMs - p.fromMs, 25 * H)                  // fall-back day
  assert.equal(p.days, 1)
  assert.throws(() => periodFromArgs({ from: '2026-11-02', to: '2026-11-01' }, 'UTC'), /before/)
  assert.throws(() => periodFromArgs({ from: '2026-02-30', to: '2026-03-01' }, 'UTC'), /real date/)
  assert.throws(() => periodFromArgs({ to: '2026-03-01' }, 'UTC'), /--from/)
})
