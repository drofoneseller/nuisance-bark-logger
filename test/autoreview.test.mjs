import test from 'node:test'
import assert from 'node:assert/strict'
import { tmpHome } from './helpers/tmp.mjs'
import { addDevice, addFile, addEpisode } from './helpers/episodes.mjs'
import { applyAutoReview, ruleTrackRecord, ruleFor } from '../src/daemon/autoreview.mjs'
import { submitReview } from '../src/ui/api.mjs'
import { parseConfig } from '../src/core/config.mjs'

const T0 = Date.UTC(2026, 10, 11, 18, 0, 0)

function setup() {
  const t = tmpHome()
  const dev = addDevice(t.db)
  let n = 0
  const ep = (activeS, { excerpt = true, status = 'pending_review' } = {}) => {
    const start = T0 + (n++) * 600_000, end = start + 30_000
    const ex = excerpt ? addFile(t.db, t.layout, { kind: 'excerpt', rel: `excerpts/e${n}.flac`, deviceId: dev.id, start, end, derivation: { window_start_ms: start, window_end_ms: end } }) : null
    const id = addEpisode(t.db, { deviceId: dev.id, start, end, excerptId: ex, status })
    t.db.prepare('UPDATE episodes SET active_ms = ? WHERE id = ?').run(Math.round(activeS * 1000), id)
    return id
  }
  const cfg = parseConfig({ auto_review: { enabled: true } })
  const st = (id) => t.db.prepare('SELECT status FROM episodes WHERE id = ?').get(id).status
  return { t, ep, cfg, st }
}

test('rule reviewer is off by default and changes nothing', () => {
  const f = setup()
  try {
    const a = f.ep(1), b = f.ep(30)
    const r = applyAutoReview(f.t.db, parseConfig({}))
    assert.equal(r.enabled, false); assert.equal(f.st(a), 'pending_review'); assert.equal(f.st(b), 'pending_review')
    assert.equal(f.t.db.prepare('SELECT COUNT(*) c FROM reviews').get().c, 0)
  } finally { f.t.cleanup() }
})

test('rule reviewer: rejects at or under 1.6 s, accepts over 6 s, leaves the middle and the already reviewed alone', () => {
  const f = setup()
  try {
    const tiny = f.ep(1.0), edge = f.ep(1.6), mid = f.ep(2.4), six = f.ep(6.0), big = f.ep(6.3), noAudio = f.ep(40, { excerpt: false }), unsure = f.ep(50, { status: 'unsure' }), open = f.ep(50, { status: 'open' })
    const dry = applyAutoReview(f.t.db, f.cfg, { dryRun: true })
    assert.deepEqual(dry.rejected, [tiny, edge]); assert.deepEqual(dry.confirmed, [big]); assert.equal(f.st(tiny), 'pending_review')
    const r = applyAutoReview(f.t.db, f.cfg, { now: 123 })
    assert.deepEqual(r.rejected, [tiny, edge]); assert.deepEqual(r.confirmed, [big]); assert.deepEqual(r.skipped, [noAudio]); assert.equal(r.left, 2)
    assert.equal(f.st(tiny), 'rejected'); assert.equal(f.st(edge), 'rejected'); assert.equal(f.st(big), 'confirmed')
    for (const id of [mid, six, noAudio]) assert.equal(f.st(id), 'pending_review')
    assert.equal(f.st(unsure), 'unsure'); assert.equal(f.st(open), 'open')
    const row = f.t.db.prepare('SELECT * FROM reviews WHERE episode_id = ?').get(big)
    assert.equal(row.reviewer, 'rule'); assert.equal(row.played_s, 0); assert.match(row.note, /6\.3 s of detected barking, over 6 s/); assert.equal(row.decided_ms, 123)
    // a second run finds nothing new
    const again = applyAutoReview(f.t.db, f.cfg)
    assert.equal(again.confirmed.length + again.rejected.length, 0)
    // the owner can override; the latest decision wins and is the owner's
    submitReview(f.t.db, f.cfg, big, { decision: 'reject', note: 'truck' })
    assert.equal(f.st(big), 'rejected')
    assert.equal(f.t.db.prepare('SELECT reviewer FROM reviews WHERE episode_id = ? ORDER BY id DESC LIMIT 1').get(big).reviewer, 'owner')
    assert.equal(applyAutoReview(f.t.db, f.cfg).confirmed.length, 0)
  } finally { f.t.cleanup() }
})

test('track record compares the limits with the owner decisions only', () => {
  const f = setup()
  try {
    const a = f.ep(10), b = f.ep(12), c = f.ep(1), d = f.ep(3), e = f.ep(20)
    submitReview(f.t.db, f.cfg, a, { decision: 'confirm' }); submitReview(f.t.db, f.cfg, b, { decision: 'reject' })
    submitReview(f.t.db, f.cfg, c, { decision: 'reject' }); submitReview(f.t.db, f.cfg, d, { decision: 'confirm' })
    applyAutoReview(f.t.db, f.cfg)
    assert.equal(f.t.db.prepare("SELECT status FROM episodes WHERE id = ?").get(e).status, 'confirmed')
    assert.deepEqual(ruleTrackRecord(f.t.db, ruleFor(f.cfg)), { above: { confirm: 1, reject: 1 }, below: { confirm: 0, reject: 1 }, between: { confirm: 1, reject: 0 } })
  } finally { f.t.cleanup() }
})

test('rule reviewer: with both limits equal nothing is left for the owner, and owner decisions are not touched', async () => {
  const { decidesAll } = await import('../src/daemon/autoreview.mjs')
  const f = setup()
  try {
    const cfg = parseConfig({ auto_review: { enabled: true, reject_max_active_s: 4, confirm_min_active_s: 4 } })
    assert.equal(decidesAll(ruleFor(cfg)), true); assert.equal(decidesAll(ruleFor(f.cfg)), false)
    assert.equal(decidesAll(ruleFor(parseConfig({ auto_review: { reject_max_active_s: 4, confirm_min_active_s: 4 } }))), false)
    const short = f.ep(2.4), edge = f.ep(4.0), over = f.ep(4.1), unsure = f.ep(3, { status: 'unsure' })
    const r = applyAutoReview(f.t.db, cfg, { now: 5 })
    assert.deepEqual(r.rejected, [short, edge]); assert.deepEqual(r.confirmed, [over]); assert.equal(r.left, 0)
    assert.equal(f.st(unsure), 'unsure')
    assert.match(f.t.db.prepare('SELECT note FROM reviews WHERE episode_id = ?').get(short).note, /2\.4 s of detected barking, at or under 4 s/)
  } finally { f.t.cleanup() }
})

test('rule reviewer: confirm_min_barks keeps a long single sound out', () => {
  const f = setup()
  try {
    const setBarks = (id, n) => f.t.db.prepare('UPDATE episodes SET barks_est = ? WHERE id = ?').run(n, id)
    const one = f.ep(5), two = f.ep(5), none = f.ep(5), short = f.ep(2)
    setBarks(one, 1); setBarks(two, 2); setBarks(short, 9)
    const all = parseConfig({ auto_review: { enabled: true, reject_max_active_s: 3, confirm_min_active_s: 3, confirm_min_barks: 2 } })
    assert.equal(ruleFor(all).minBarks, 2); assert.equal(ruleFor(f.cfg).minBarks, null)
    const dry = applyAutoReview(f.t.db, all, { dryRun: true })
    assert.deepEqual(dry.confirmed, [two]); assert.deepEqual(dry.rejected, [one, none, short]); assert.equal(dry.left, 0)
    // with a middle band, too few barks leaves the episode for the owner instead
    const mid = parseConfig({ auto_review: { enabled: true, reject_max_active_s: 1, confirm_min_active_s: 3, confirm_min_barks: 2 } })
    const d2 = applyAutoReview(f.t.db, mid, { dryRun: true })
    assert.deepEqual(d2.confirmed, [two]); assert.deepEqual(d2.rejected, []); assert.equal(d2.left, 3)
    applyAutoReview(f.t.db, all, { now: 9 })
    assert.match(f.t.db.prepare('SELECT note FROM reviews WHERE episode_id = ?').get(one).note, /only 1 separate bark, fewer than 2/)
    assert.match(f.t.db.prepare('SELECT note FROM reviews WHERE episode_id = ?').get(short).note, /at or under 3 s/)
  } finally { f.t.cleanup() }
})
