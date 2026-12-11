import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { tmpHome } from './helpers/tmp.mjs'
import { addDevice, addFile, addEpisode } from './helpers/episodes.mjs'
import { planPrune, applyPrune } from '../src/daemon/pruner.mjs'

const H = 3_600_000, DAY = 86_400_000
const NOW = Date.UTC(2026, 10, 20, 12, 0, 0)

function build() {
  const t = tmpHome(); const dev = addDevice(t.db)
  const ch = (name, ageH, { classified = true } = {}) => {
    const end = NOW - ageH * H
    const id = addFile(t.db, t.layout, { rel: `media/${name}.flac`, deviceId: dev.id, start: end - 60_000, end })
    if (classified) t.db.prepare('INSERT INTO chunk_progress (file_id, classified_ms, frames, hot_frames) VALUES (?, 1, 1, 1)').run(id)
    return id
  }
  const ids = {
    old: ch('old', 48), fresh: ch('fresh', 2), unclassified: ch('unclassified', 50, { classified: false }),
    pendingPinned: ch('pending', 40), confirmedPinned: ch('confirmed', 100), rejectedRecent: ch('rejrecent', 60), rejectedOld: ch('rejold', 300),
  }
  const span = (id) => t.db.prepare('SELECT span_start_ms s, span_end_ms e FROM files WHERE id = ?').get(id)
  const ep = (id, status, extra = {}) => { const s = span(id); return addEpisode(t.db, { deviceId: dev.id, start: s.s + 10_000, end: s.e - 10_000, status, ...extra }) }
  const e1 = ep(ids.pendingPinned, 'pending_review'), e2 = ep(ids.confirmedPinned, 'confirmed')
  const e3 = ep(ids.rejectedRecent, 'rejected'), e4 = ep(ids.rejectedOld, 'rejected')
  const rev = (e, at) => t.db.prepare("INSERT INTO reviews (episode_id, decision, reviewer, decided_ms, played_json, played_s, ui_version, snapshot_json) VALUES (?, 'reject', 'r', ?, '[]', 0, '1', '{}')").run(e, at)
  rev(e3, NOW - 2 * DAY); rev(e4, NOW - 10 * DAY)
  // the rejected-old episode's excerpt and spectrogram
  const exOld = addFile(t.db, t.layout, { kind: 'excerpt', rel: 'excerpts/old.flac', deviceId: dev.id, start: 1, end: 2, derivation: { episode_id: e4 }, retention: 'pinned' })
  const spOld = addFile(t.db, t.layout, { kind: 'spectrogram', rel: 'excerpts/old.png', deviceId: dev.id, start: 1, end: 2, derivation: { episode_id: e4 }, retention: 'pinned' })
  const exKeep = addFile(t.db, t.layout, { kind: 'excerpt', rel: 'excerpts/keep.flac', deviceId: dev.id, start: 1, end: 2, derivation: { episode_id: e3 }, retention: 'pinned' })
  return { t, dev, ids, exOld, spOld, exKeep }
}

test('dry run lists exactly the pins and deletions expected, and changes nothing', () => {
  const b = build()
  try {
    const before = JSON.stringify(b.t.db.prepare('SELECT id, retention, deleted_ms FROM files ORDER BY id').all())
    const plan = planPrune(b.t.db, b.t.cfg, NOW)
    const ch = Object.fromEntries(plan.retentionChanges.map((c) => [c.path, c.to]))
    assert.deepEqual(ch, { 'media/pending.flac': 'pinned', 'media/confirmed.flac': 'evidence', 'media/rejrecent.flac': 'pinned' })
    assert.deepEqual(plan.deletes.map((d) => [d.path, d.reason]).sort(), [
      ['excerpts/old.flac', 'rejected_grace_expired'], ['excerpts/old.png', 'rejected_grace_expired'],
      ['media/old.flac', 'buffer_expired'], ['media/rejold.flac', 'buffer_expired'],
    ])
    const dry = applyPrune(b.t.db, b.t.layout, b.t.cfg, { now: NOW, dryRun: true })
    assert.equal(dry.applied, false)
    assert.equal(JSON.stringify(b.t.db.prepare('SELECT id, retention, deleted_ms FROM files ORDER BY id').all()), before)
    assert.ok(fs.existsSync(path.join(b.t.layout.mediaRoot, 'media/old.flac')))
  } finally { b.t.cleanup() }
})

test('apply: only eligible buffer chunks are deleted and their rows are kept with a reason', () => {
  const b = build()
  try {
    const r = applyPrune(b.t.db, b.t.layout, b.t.cfg, { now: NOW })
    assert.equal(r.removed, 4)
    for (const gone of ['media/old.flac', 'media/rejold.flac', 'excerpts/old.flac', 'excerpts/old.png']) {
      assert.ok(!fs.existsSync(path.join(b.t.layout.mediaRoot, gone)), gone)
      const row = b.t.db.prepare('SELECT * FROM files WHERE path = ?').get(gone)
      assert.equal(row.deleted_ms, NOW); assert.ok(row.delete_reason)
    }
    for (const kept of ['media/fresh.flac', 'media/unclassified.flac', 'media/pending.flac', 'media/confirmed.flac', 'media/rejrecent.flac', 'excerpts/keep.flac']) {
      assert.ok(fs.existsSync(path.join(b.t.layout.mediaRoot, kept)), kept)
      assert.equal(b.t.db.prepare('SELECT deleted_ms FROM files WHERE path = ?').get(kept).deleted_ms, null)
    }
    assert.equal(b.t.db.prepare("SELECT retention FROM files WHERE path = 'media/confirmed.flac'").get().retention, 'evidence')
    assert.equal(b.t.db.prepare('SELECT COUNT(*) c FROM files').get().c, 10)   // rows survive
    // idempotent
    assert.equal(applyPrune(b.t.db, b.t.layout, b.t.cfg, { now: NOW }).removed, 0)
  } finally { b.t.cleanup() }
})

test('rejected episodes unpin after the grace period; a later confirm re-pins as evidence', () => {
  const b = build()
  try {
    const rr = b.t.db.prepare("SELECT id FROM episodes WHERE status = 'rejected' ORDER BY id").all()
    // 7 days after the recent rejection (made at NOW - 2 days) its chunk is no longer pinned and is old enough to go
    const later = NOW + 6 * DAY
    const plan = planPrune(b.t.db, b.t.cfg, later)
    assert.ok(plan.deletes.some((d) => d.path === 'media/rejrecent.flac'))
    assert.ok(plan.deletes.some((d) => d.path === 'excerpts/keep.flac'))
    b.t.db.prepare("UPDATE episodes SET status = 'confirmed' WHERE id = ?").run(rr[0].id)
    assert.ok(!planPrune(b.t.db, b.t.cfg, later).deletes.some((d) => d.path === 'media/rejrecent.flac'))
  } finally { b.t.cleanup() }
})

test('an episode still pending review after retention.unreviewed_days expires; confirmed and unsure ones do not', () => {
  const t = tmpHome()
  try {
    const dev = addDevice(t.db)
    const cfg = { ...t.cfg, retention: { ...t.cfg.retention, unreviewed_days: 30 } }
    const mk = (name, ageDays, status) => {
      const end = NOW - ageDays * DAY
      const chunk = addFile(t.db, t.layout, { rel: `media/${name}.flac`, deviceId: dev.id, start: end - 60_000, end })
      t.db.prepare('INSERT INTO chunk_progress (file_id, classified_ms, frames, hot_frames) VALUES (?, 1, 1, 1)').run(chunk)
      const ep = addEpisode(t.db, { deviceId: dev.id, start: end - 50_000, end: end - 10_000, status })
      const ex = addFile(t.db, t.layout, { kind: 'excerpt', rel: `excerpts/${name}.flac`, deviceId: dev.id, start: 1, end: 2, derivation: { episode_id: ep }, retention: 'pinned' })
      return { chunk, ep, ex }
    }
    const oldPending = mk('oldpending', 31, 'pending_review'), newPending = mk('newpending', 29, 'pending_review')
    const oldConfirmed = mk('oldconfirmed', 90, 'confirmed'), oldUnsure = mk('oldunsure', 90, 'unsure')
    const orphan = addFile(t.db, t.layout, { kind: 'excerpt', rel: 'excerpts/orphan.flac', deviceId: dev.id, start: 1, end: 2, derivation: { episode_id: 99999 }, retention: 'pinned' })
    const r = applyPrune(t.db, t.layout, cfg, { now: NOW })
    const file = (id) => t.db.prepare('SELECT retention, deleted_ms, delete_reason FROM files WHERE id = ?').get(id)
    const status = (id) => t.db.prepare('SELECT status FROM episodes WHERE id = ?').get(id).status
    assert.deepEqual(r.expire, [oldPending.ep])
    assert.equal(status(oldPending.ep), 'expired')
    assert.equal(file(oldPending.ex).delete_reason, 'unreviewed_expired')
    assert.equal(file(oldPending.chunk).delete_reason, 'buffer_expired')
    assert.equal(file(orphan).delete_reason, 'episode_dropped')
    assert.equal(status(newPending.ep), 'pending_review')
    for (const k of [newPending, oldConfirmed, oldUnsure]) { assert.equal(file(k.ex).deleted_ms, null); assert.equal(file(k.chunk).deleted_ms, null) }
    assert.equal(file(oldConfirmed.chunk).retention, 'evidence')
    // a second pass changes nothing more, and 0 turns expiry off
    assert.equal(applyPrune(t.db, t.layout, cfg, { now: NOW }).removed, 0)
    const off = planPrune(t.db, { ...cfg, retention: { ...cfg.retention, unreviewed_days: 0 } }, NOW + 365 * DAY)
    assert.deepEqual(off.expire, [])
  } finally { t.cleanup?.() }
})

test('older excerpt copies of an episode are deleted; the current one and a newer one being written are kept', () => {
  const t = tmpHome()
  try {
    const dev = addDevice(t.db)
    const ep = addEpisode(t.db, { deviceId: dev.id, start: NOW - 2 * H, end: NOW - H, status: 'pending_review' })
    const ex = (n) => addFile(t.db, t.layout, { kind: 'excerpt', rel: `excerpts/e${n}.flac`, deviceId: dev.id, start: 1, end: 2, derivation: { episode_id: ep }, retention: 'pinned' })
    const sp = (n, of) => {
      const id = addFile(t.db, t.layout, { kind: 'spectrogram', rel: `excerpts/e${n}.png`, deviceId: dev.id, start: 1, end: 2, derivation: { episode_id: ep }, retention: 'pinned' })
      t.db.prepare('UPDATE files SET derived_from = ? WHERE id = ?').run(JSON.stringify([of]), id); return id
    }
    const e1 = ex(1), s1 = sp(1, e1), e2 = ex(2), s2 = sp(2, e2), e3 = ex(3), s3 = sp(3, e3)
    t.db.prepare('UPDATE episodes SET excerpt_file_id = ? WHERE id = ?').run(e2, ep)   // e2 is current; e3 is still being registered
    applyPrune(t.db, t.layout, t.cfg, { now: NOW })
    const reason = (id) => t.db.prepare('SELECT delete_reason r FROM files WHERE id = ?').get(id).r
    assert.deepEqual([e1, s1].map(reason), ['superseded', 'superseded'])
    assert.deepEqual([e2, s2, e3, s3].map(reason), [null, null, null, null])
  } finally { t.cleanup() }
})

test('video: kept where it overlaps an episode, buffer video goes after video.buffer_hours, nothing outlives video.keep_days', () => {
  const t = tmpHome()
  try {
    const dev = addDevice(t.db)
    const cfg = { ...t.cfg, video: { ...t.cfg.video, enabled: true, buffer_hours: 2, keep_days: 30 } }
    const vid = (name, endAgoMs) => addFile(t.db, t.layout, { kind: 'chunk_video', rel: `media/${name}.mp4`, deviceId: dev.id, start: NOW - endAgoMs - 60_000, end: NOW - endAgoMs })
    const ep = (endAgoMs, status) => addEpisode(t.db, { deviceId: dev.id, start: NOW - endAgoMs - 50_000, end: NOW - endAgoMs - 10_000, status })
    const fresh = vid('fresh', 1 * H), stale = vid('stale', 3 * H)
    const withPending = vid('pending', 5 * H); ep(5 * H, 'pending_review')
    const withConfirmed = vid('confirmed', 10 * DAY); ep(10 * DAY, 'confirmed')
    const oldConfirmed = vid('oldconfirmed', 31 * DAY); ep(31 * DAY, 'confirmed')
    // audio that is not classified yet holds back the buffer deletion of later video
    const waiting = vid('waiting', 2.5 * H)
    addFile(t.db, t.layout, { rel: 'media/unclassified.flac', deviceId: dev.id, start: NOW - 2.9 * H, end: NOW - 2.8 * H })
    applyPrune(t.db, t.layout, cfg, { now: NOW })
    const f = (id) => ({ ...t.db.prepare("SELECT retention, delete_reason FROM files WHERE id = ?").get(id) })
    assert.equal(f(fresh).delete_reason, null)
    assert.equal(f(stale).delete_reason, 'video_buffer_expired')
    assert.deepEqual(f(withPending), { retention: 'pinned', delete_reason: null })
    assert.deepEqual(f(withConfirmed), { retention: 'pinned', delete_reason: null })   // pinned, never 'evidence'
    assert.equal(f(oldConfirmed).delete_reason, 'video_expired')
    assert.equal(f(waiting).delete_reason, null)
  } finally { t.cleanup() }
})
