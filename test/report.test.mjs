import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { execFileSync, spawnSync } from 'node:child_process'
import { tmpHome } from './helpers/tmp.mjs'
import { addDevice, addFile, addEpisode } from './helpers/episodes.mjs'
import { localToMs } from '../src/core/when.mjs'
import { periodFromArgs } from '../src/report/period.mjs'
import { gatherReport } from '../src/report/data.mjs'
import { renderHtml } from '../src/report/html.mjs'
import { episodesCsv } from '../src/report/csv.mjs'
import { buildManifest } from '../src/evidence/manifest.mjs'
import { buildReport } from '../src/cli/report.mjs'
import { findChrome } from '../src/report/pdf.mjs'
import { parseConfig } from '../src/core/config.mjs'
import { bucketOf } from '../src/report/charts.mjs'

const TZ = 'America/Denver'
const L = (d, h, mi = 0, mo = 11) => localToMs(2026, mo, d, h, mi, 0, TZ)
const NOW = L(10, 12)
const sha = (s) => crypto.createHash('sha256').update(s).digest('hex')

// Period Nov 1 to Nov 3, 2026 (Nov 1 has 25 hours: clocks go back). Three confirmed episodes, one rejected, one pending.
function build({ named = false, evilName = false } = {}) {
  const t = tmpHome(); const dev = addDevice(t.db)
  t.db.prepare("UPDATE devices SET source_device_id = 'yard' WHERE id = ?").run(dev.id)
  const eps = {}
  const mk = (key, s, e, status, barks) => {
    const body = `chunk-${key}`
    const c = addFile(t.db, t.layout, { rel: `media/${key}.flac`, bytes: body, sha: sha(body), deviceId: dev.id, start: s - 30_000, end: e + 30_000 })
    const ex = addFile(t.db, t.layout, { kind: 'excerpt', rel: `excerpts/${key}.flac`, bytes: 'ex' + key, sha: sha('ex' + key), deviceId: dev.id, start: s - 60_000, end: e + 60_000, derivation: { window_start_ms: s - 60_000, window_end_ms: e + 60_000 } })
    const png = Buffer.from('89504e470d0a1a0a', 'hex')
    addFile(t.db, t.layout, { kind: 'spectrogram', rel: `excerpts/${key}.png`, bytes: png, sha: sha(png), deviceId: dev.id, start: s - 60_000, end: e + 60_000, derivedFrom: [ex] })
    const id = addEpisode(t.db, { deviceId: dev.id, start: s, end: e, status, excerptId: ex })
    t.db.prepare('UPDATE episodes SET barks_est = ?, active_ms = ? WHERE id = ?').run(barks, Math.round((e - s) * 0.6), id)
    t.db.prepare(`INSERT INTO detections (device_id, source, media_start_s, media_end_s, start_ms, end_ms, peak_score, mean_score, hot_frames, barks_est, model_sha256, threshold, episode_id)
                  VALUES (?, 'local', 0, 1, ?, ?, 0.9, 0.5, 3, ?, 'm', 0.3, ?)`).run(dev.id, s, s + Math.round((e - s) * 0.6), barks, id)
    if (status === 'confirmed' || status === 'rejected') t.db.prepare("INSERT INTO reviews (episode_id, decision, reviewer, decided_ms, played_json, played_s, ui_version, snapshot_json) VALUES (?, ?, 'owner', ?, '[]', 30, '1', '{}')").run(id, status === 'confirmed' ? 'confirm' : 'reject', e + 3_600_000)
    eps[key] = id
    return id
  }
  mk('night', L(1, 23, 30), L(1, 23, 50), 'confirmed', 40)          // 20 min, inside the night of Nov 1
  mk('cross', L(2, 6, 30), L(2, 7, 30), 'confirmed', 100)             // 1 h across 07:00; 30 min of it at night, a different night's morning
  mk('day', L(3, 14, 0), L(3, 14, 10), 'confirmed', 20)               // 10 min in the afternoon
  mk('rej', L(2, 15, 0), L(2, 15, 5), 'rejected', 5)
  mk('pend', L(3, 16, 0), L(3, 16, 5), 'pending_review', 7)
  // listening: all of Nov 1 to Nov 3 except Nov 2 from 02:00 to 04:00 (2 h) and from the end of Nov 3 14:30 on
  const span = (a, b, state, reason = null) => t.db.prepare('INSERT INTO coverage_spans (device_id, start_ms, end_ms, state, reason) VALUES (?, ?, ?, ?, ?)').run(dev.id, a, b, state, reason)
  span(L(1, 0), L(2, 2), 'listening'); span(L(2, 2), L(2, 4), 'not_listening', 'process_down'); span(L(2, 4), L(4, 0), 'listening')
  if (named) {
    t.db.prepare("INSERT INTO voices (id, name, n_barks, created_ms, updated_ms) VALUES (1, ?, 10, 1, 1), (2, 'Small dog', 10, 1, 1), (3, NULL, 5, 1, 1)").run(evilName ? '<b>Big</b> "dog" & co' : 'Big dog')
    const bark = (key, ms, v) => t.db.prepare(`INSERT INTO bark_features (detection_id, device_id, onset_ms, dur_ms, usable, feature_version, feat, voice_id, voice_source, created_ms)
      VALUES ((SELECT id FROM detections WHERE episode_id = ?), ?, ?, 200, 1, 1, ?, ?, 'auto', 1)`).run(eps[key], dev.id, ms, Buffer.alloc(76), v)
    const s = L(1, 23, 30)
    for (let i = 0; i < 24; i++) bark('night', s + i * 2000, 1)            // 24 barks of the big dog
    for (let i = 0; i < 16; i++) bark('night', s + 60_000 + i * 1000, null) // 16 not grouped
    for (let i = 0; i < 30; i++) bark('cross', L(2, 6, 31) + i * 2000, 2)
    for (let i = 0; i < 70; i++) bark('cross', L(2, 6, 40) + i * 1500, 3)    // an unnamed voice counts as unassigned in the report
    for (let i = 0; i < 3; i++) bark('day', L(3, 14, 1) + i * 90_000, 1)    // a stray: 3 barks far apart, still counted for the dog
  }
  const period = periodFromArgs({ from: '2026-11-01', to: '2026-11-03' }, TZ)
  return { t, dev, eps, period }
}
const model = (b, extra = {}) => gatherReport({ db: b.t.db, cfg: b.t.cfg, layout: b.t.layout, period: b.period, now: NOW, ...extra })

test('totals count confirmed episodes only; others are counts', () => {
  const b = build()
  try {
    const m = model(b)
    assert.deepEqual(m.counts, { confirmed: 3, pending: 1, unsure: 0, rejected: 1 })
    const s = m.summary
    assert.equal(s.episodes, 3); assert.equal(s.barks, 160)
    // barking time = detections only (60 % of each episode): 12 + 36 + 6 min
    assert.equal(Math.round(s.activeMs / 60_000), 54)
    assert.equal(s.longest.id, b.eps.cross); assert.equal(s.worst.day, '2026-11-02')
    assert.equal(m.dogs, null)                                     // no named voice: the per-dog section is omitted
  } finally { b.t.cleanup() }
})

test('coverage is honest: listening share, the gap with its reason, a DST day of 25 hours', () => {
  const b = build()
  try {
    const m = model(b)
    const c = m.coverage
    assert.equal(c.windowMs, NOW > b.period.toMs ? b.period.toMs - b.period.fromMs : 0)
    assert.equal(b.period.toMs - b.period.fromMs, (25 + 24 + 24) * 3_600_000)
    assert.equal(Math.round(c.listeningMs / 3_600_000), 71)
    assert.ok(Math.abs(c.pct - (100 * 71) / 73) < 0.01)
    const gap = c.gaps.find((g) => g.ms >= 3_600_000)
    assert.equal(gap.reason, 'process_down'); assert.equal(gap.ms, 2 * 3_600_000)
    const d1 = m.days.find((d) => d.day === '2026-11-01')
    assert.equal(d1.windowMs, 25 * 3_600_000)
    assert.equal(m.days.find((d) => d.day === '2026-11-02').listeningMs, 22 * 3_600_000)
  } finally { b.t.cleanup() }
})

test('nights between 22:00 and 07:00, hours of day and per-day figures', () => {
  const b = build()
  try {
    const m = model(b)
    // 23:30 on Nov 1 and 06:30 on Nov 2 both belong to the night that began on the evening of Nov 1: one night, not two
    assert.equal(m.summary.nightsWithBarking, 1)
    assert.ok(m.summary.nightsListened >= 2)
    const d2 = m.days.find((d) => d.day === '2026-11-02')
    assert.equal(d2.episodes, 1)
    assert.equal(Math.round(d2.nightMs / 60_000), 30)              // barking 06:30 to 07:06: the 30 minutes before 07:00 are night
  } finally { b.t.cleanup() }
})

test('hour-of-day bins: barking is split at hour boundaries', () => {
  const b = build()
  try {
    const h = model(b).hours.map((ms) => Math.round(ms / 60_000))
    assert.equal(h[23], 12)                                        // 23:30 to 23:42
    assert.equal(h[6], 30); assert.equal(h[7], 6)                  // 06:30 to 07:06
    assert.equal(h[14], 6)
    assert.equal(h.reduce((a, x) => a + x, 0), 54)
  } finally { b.t.cleanup() }
})

test('per-dog section appears only with a named voice; unassigned is its own row; names are escaped', () => {
  const b = build({ named: true, evilName: true })
  try {
    const m = model(b)
    assert.ok(m.dogs)
    assert.equal(m.dogs.rows.length, 2)
    const big = m.dogs.rows.find((r) => /Big/.test(r.name)), small = m.dogs.rows.find((r) => r.name === 'Small dog')
    assert.equal(big.barks, 27); assert.equal(big.episodes, 2); assert.equal(small.barks, 30); assert.equal(small.episodes, 1)
    assert.equal(m.dogs.unassigned.barks, 160 - 57)
    const html = renderHtml(m)
    assert.match(html, /id="dogs"/); assert.match(html, /Unassigned \(not matched to a named dog\)/); assert.match(html, /Dog \(by sound\)/)
    assert.ok(!html.includes('<b>Big</b>')); assert.match(html, /&lt;b&gt;Big&lt;\/b&gt; &quot;dog&quot; &amp; co/)
    const csv = episodesCsv(m)
    assert.match(csv, /"<b>Big<\/b> ""dog"" & co \(24\)"/)
  } finally { b.t.cleanup() }
})

test('the HTML is self-contained, in the required order, with the manifest hash on the last page', async () => {
  const b = build()
  try {
    const manifest = await buildManifest({ db: b.t.db, layout: b.t.layout, cfg: b.t.cfg, period: b.period, now: NOW })
    const m = model(b, { manifest })
    const html = renderHtml(m)
    assert.ok(!/<script/i.test(html)); assert.ok(!/<link\b/i.test(html)); assert.ok(!/@import|url\(http/i.test(html))
    assert.deepEqual([...html.matchAll(/https?:\/\/[^"'\s)]+/g)].map((x) => x[0]).filter((u) => u !== 'http://www.w3.org/2000/svg'), [])
    const ids = [...html.matchAll(/<section class="page" id="(\w+)"/g)].map((x) => x[1])
    assert.deepEqual(ids, ['summary', 'charts', 'days', 'log', 'method', 'manifest'])      // no "dogs" section without named voices
    assert.ok(html.lastIndexOf(manifest.manifest_sha256) > html.indexOf('id="manifest"'))
    assert.ok(!/Dog \(by sound\)/.test(html))
    assert.match(html, /<svg class="chart"/); assert.match(html, /@page/); assert.match(html, /counter\(pages\)/); assert.match(html, /print-color-adjust: exact/)
    assert.match(html, /America\/Denver/); assert.match(html, /<img src="data:image\/png;base64,/)
    for (const w of ['estimate', 'confirmed', 'awaiting review', 'rejected']) assert.ok(html.includes(w), w)
  } finally { b.t.cleanup() }
})

test('the CSV has one row per confirmed episode and neutralises spreadsheet formulas', () => {
  const b = build()
  try {
    const m = model(b)
    m.episodes[0].dogs = [{ name: '=HYPERLINK("x")', barks: 3 }]
    const rows = episodesCsv(m).trim().split('\r\n')
    assert.equal(rows.length, 4)
    assert.match(rows[0], /^episode_id,date_local,start_local/)
    assert.match(rows[1], /2026-11-01,23:30:00,23:50:00,1200,720/)
    assert.match(rows[1], /"'=HYPERLINK\(""x""\) \(3\)"/)
  } finally { b.t.cleanup() }
})

test('rbl report writes html, csv and manifest (and says why there is no PDF); rbl verify checks it', async () => {
  const b = build()
  try {
    const out = path.join(b.t.home, 'rep')
    const r = await buildReport({ db: b.t.db, layout: b.t.layout, cfg: b.t.cfg, flags: { from: '2026-11-01', to: '2026-11-03', out, 'no-pdf': true }, now: NOW })
    for (const f of ['report.html', 'episodes.csv', 'manifest.json', 'SHA256SUMS']) assert.ok(fs.existsSync(path.join(out, f)), f)
    assert.equal(r.pdf, null); assert.match(r.pdfReason, /skipped/)
    assert.equal(b.t.db.prepare('SELECT COUNT(*) c FROM reports').get().c, 1)
    const env = { ...process.env, RBL_HOME: b.t.home }
    const ok = spawnSync('node', ['bin/rbl.mjs', 'verify', path.join(out, 'manifest.json')], { env, encoding: 'utf8' })
    assert.equal(ok.status, 0, ok.stdout + ok.stderr); assert.match(ok.stdout, /OK: every file matches/)
    fs.chmodSync(path.join(b.t.layout.mediaRoot, 'media/night.flac'), 0o644); fs.writeFileSync(path.join(b.t.layout.mediaRoot, 'media/night.flac'), 'tampered')
    const bad = spawnSync('node', ['bin/rbl.mjs', 'verify', path.join(out, 'manifest.json')], { env, encoding: 'utf8' })
    assert.equal(bad.status, 1); assert.match(bad.stdout, /PROBLEM .*media\/night\.flac/)
    const cli = spawnSync('node', ['bin/rbl.mjs', 'report', '--from', '2026-11-01', '--to', '2026-11-03', '--out', path.join(b.t.home, 'rep2'), '--no-pdf'], { env, encoding: 'utf8' })
    assert.equal(cli.status, 0, cli.stderr); assert.match(cli.stdout, /Report for 2026-11-01 to 2026-11-03: 3 confirmed/); assert.match(cli.stdout, /No PDF \(skipped/)
    assert.match(cli.stdout, /WARNING: 1 evidence file/)           // the tampered chunk is noticed by the new manifest
  } finally { b.t.cleanup() }
})

test('bucket boundaries and Chrome lookup', () => {
  assert.deepEqual([0, 0.5, 4.9, 5, 14.9, 15, 29, 30, 59, 60, 300].map(bucketOf), [0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5])
  assert.equal(findChrome({ RBL_CHROME: '/nonexistent/chrome', PATH: '' }) === null || process.platform === 'darwin', true)
  assert.equal(findChrome({ RBL_CHROME: process.execPath, PATH: '' }), process.execPath)
})

test('config accepts the optional report lines', () => {
  assert.deepEqual(parseConfig({ report: { title: 'T' } }).report, { title: 'T', location: '', prepared_by: '' })
})

test('an empty period still makes a sensible report (no confirmed episodes, nothing listened)', async () => {
  const t = tmpHome()
  try {
    addDevice(t.db)
    const period = periodFromArgs({ from: '2026-11-01', to: '2026-11-02' }, TZ)
    const manifest = await buildManifest({ db: t.db, layout: t.layout, cfg: t.cfg, period, now: NOW })
    const m = gatherReport({ db: t.db, cfg: t.cfg, layout: t.layout, period, now: NOW, manifest })
    assert.equal(m.summary.episodes, 0); assert.equal(m.coverage.pct, 0); assert.equal(m.summary.longest, null); assert.equal(m.summary.worst, null)
    const html = renderHtml(m)
    assert.match(html, /No barking episodes were confirmed/); assert.match(html, /No confirmed episodes in this period/)
    assert.ok(!/NaN|undefined|Infinity/.test(html))
    assert.equal(episodesCsv(m).trim().split('\r\n').length, 1)
  } finally { t.cleanup() }
})

test('a period that has not ended counts coverage only up to now', () => {
  const b = build()
  try {
    const period = periodFromArgs({ from: '2026-11-01', to: '2026-11-30' }, TZ)
    const m = gatherReport({ db: b.t.db, cfg: b.t.cfg, layout: b.t.layout, period, now: L(4, 0) })
    assert.equal(m.partial, true); assert.equal(m.coverage.windowMs, L(4, 0) - period.fromMs)
    assert.equal(m.days.find((d) => d.day === '2026-11-20').future, true)
    assert.match(renderHtml(m), /still running when this report was made/)
  } finally { b.t.cleanup() }
})
