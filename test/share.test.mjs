import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { execFileSync, spawnSync } from 'node:child_process'
import { buildSharePage, clipWindow, MIDDLEWARE } from '../src/share/page.mjs'
import { parseConfig } from '../src/core/config.mjs'
import { tmpHome } from './helpers/tmp.mjs'
import { addDevice, addEpisode, addFile } from './helpers/episodes.mjs'

const hasFfmpeg = spawnSync('ffmpeg', ['-version']).status === 0

test('share: the clip window is the episode plus the pad, kept inside the excerpt', () => {
  const ex = { span_start_ms: 1_000_000, span_end_ms: 1_180_000 }
  assert.deepEqual(clipWindow({ start_ms: 1_060_000, end_ms: 1_090_000 }, ex, 5000), { from_ms: 1_055_000, to_ms: 1_095_000, ss: 55, t: 40 })
  assert.deepEqual(clipWindow({ start_ms: 1_002_000, end_ms: 1_179_000 }, ex, 5000), { from_ms: 1_000_000, to_ms: 1_180_000, ss: 0, t: 180 })
  assert.equal(clipWindow({ start_ms: 2_000_000, end_ms: 2_010_000 }, ex, 5000), null)
})

test('share: the gate fails closed and never contains a password', () => {
  assert.match(MIDDLEWARE, /status: 503/); assert.match(MIDDLEWARE, /status: 401/); assert.match(MIDDLEWARE, /process\.env\.PAGE_PASSWORD/)
})

test('share: writes one clip per counted episode of the period, a page that links them, and the gate', { skip: !hasFfmpeg }, async () => {
  const t = tmpHome()
  try {
    const dev = addDevice(t.db)
    const cfg = parseConfig({ timezone: 'America/Denver', report: { title: 'Test <log>' } })
    const start = Date.UTC(2026, 10, 11, 19, 0, 0), exStart = start - 60_000, exEnd = start + 80_000
    const rel = 'excerpts/a.flac', abs = path.join(t.layout.mediaRoot, rel)
    fs.mkdirSync(path.dirname(abs), { recursive: true })
    execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'sine=frequency=600:sample_rate=8000:duration=140', '-ac', '1', '-y', abs])
    const ex = addFile(t.db, t.layout, { kind: 'excerpt', rel, deviceId: dev.id, start: exStart, end: exEnd, write: false, sha: 'feedface' })
    const a = addEpisode(t.db, { deviceId: dev.id, start, end: start + 20_000, status: 'confirmed', excerptId: ex })
    addEpisode(t.db, { deviceId: dev.id, start: start + 3_600_000, end: start + 3_610_000, status: 'rejected' })
    const gone = addEpisode(t.db, { deviceId: dev.id, start: start + 7_200_000, end: start + 7_210_000, status: 'confirmed' })
    addEpisode(t.db, { deviceId: dev.id, start: start + 3 * 86_400_000, end: start + 3 * 86_400_000 + 9000, status: 'confirmed', excerptId: ex })   // outside the period
    const out = path.join(t.home, 'site')
    const r = await buildSharePage({ db: t.db, layout: t.layout, cfg, flags: { from: '2026-11-11', to: '2026-11-11', out }, now: Date.UTC(2026, 10, 20) })
    assert.equal(r.episodes, 2); assert.equal(r.clips, 1); assert.deepEqual(r.missing, [gone])
    const files = fs.readdirSync(path.join(out, 'audio'))
    assert.deepEqual(files, [`20261111-120000-episode-${a}.mp3`])
    const secs = Number(execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', path.join(out, 'audio', files[0])]).toString())
    assert.ok(Math.abs(secs - 30) < 0.5, String(secs))   // 20 s episode plus 5 s either side
    const html = fs.readFileSync(path.join(out, 'index.html'), 'utf8')
    assert.match(html, /Test &lt;log&gt;/); assert.match(html, new RegExp(`audio/${files[0]}`)); assert.match(html, /feedface/); assert.match(html, /no longer on file/)
    assert.doesNotMatch(html, /<script/)
    for (const f of ['middleware.js', 'vercel.json', 'package.json', 'robots.txt', 'clips.json']) assert.ok(fs.existsSync(path.join(out, f)), f)
    assert.equal(JSON.parse(fs.readFileSync(path.join(out, 'vercel.json'), 'utf8')).framework, null)
    await assert.rejects(buildSharePage({ db: t.db, layout: t.layout, cfg, flags: { from: '2026-11-11', to: '2026-11-11', out } }), /not empty/)
  } finally { t.cleanup() }
})

test('periods: --days counts back from --to, or from today in the local timezone', async () => {
  const { periodFromArgs } = await import('../src/report/period.mjs')
  const now = Date.UTC(2026, 11, 4, 3, 0, 0)   // 3 Dec, 20:00 in Denver
  assert.deepEqual([periodFromArgs({ days: '7' }, 'America/Denver', now).fromDay, periodFromArgs({ days: '7' }, 'America/Denver', now).toDay], ['2026-11-27', '2026-12-03'])
  assert.equal(periodFromArgs({ days: 3, to: '2026-11-10' }, 'UTC', now).fromDay, '2026-11-08')
  assert.equal(periodFromArgs({ days: 3, from: '2026-11-01', to: '2026-11-10' }, 'UTC', now).fromDay, '2026-11-01')   // explicit --from wins
  assert.throws(() => periodFromArgs({ days: '0' }, 'UTC', now), /--days/)
})

test('share: publishing needs a configured command, reuses the site folder, and reports whether the gate held', { skip: !hasFfmpeg }, async () => {
  const { buildAndPublish, publishSite, siteDir } = await import('../src/share/page.mjs')
  const t = tmpHome()
  try {
    const dev = addDevice(t.db)
    const start = Date.UTC(2026, 10, 11, 19, 0, 0)
    const rel = 'excerpts/a.flac', abs = path.join(t.layout.mediaRoot, rel)
    fs.mkdirSync(path.dirname(abs), { recursive: true })
    execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'sine=frequency=600:sample_rate=8000:duration=140', '-ac', '1', '-y', abs])
    const ex = addFile(t.db, t.layout, { kind: 'excerpt', rel, deviceId: dev.id, start: start - 60_000, end: start + 80_000, write: false })
    addEpisode(t.db, { deviceId: dev.id, start, end: start + 20_000, status: 'confirmed', excerptId: ex })
    addEpisode(t.db, { deviceId: dev.id, start: start - 10 * 86_400_000, end: start - 10 * 86_400_000 + 9000, status: 'confirmed', excerptId: ex })   // older than 7 days
    const now = Date.UTC(2026, 10, 13, 20, 0, 0)
    await assert.rejects(buildAndPublish({ db: t.db, layout: t.layout, cfg: parseConfig({ timezone: 'America/Denver' }), now }), /not set up/)
    const cfg = parseConfig({ timezone: 'America/Denver', share: { publish_command: ['upload', '--now'], url: 'https://page.example/' } })
    const dir = siteDir(t.layout)
    fs.mkdirSync(path.join(dir, '.vercel'), { recursive: true }); fs.writeFileSync(path.join(dir, '.vercel', 'project.json'), '{}')
    const ran = [], asked = []
    const exec = async (c, a, o) => { ran.push([c, a, o.cwd]); return { stdout: 'building\nhttps://page.example\n' } }
    const closed = await buildAndPublish({ db: t.db, layout: t.layout, cfg, toDay: '2026-11-12', now, exec, fetchImpl: async (u) => { asked.push(u); return { status: 401 } } })
    assert.deepEqual(ran, [['upload', ['--now'], dir]])
    assert.deepEqual([closed.built.period.fromDay, closed.built.period.toDay, closed.built.clips], ['2026-11-06', '2026-11-12', 1])
    assert.equal(closed.pub.gate, 'closed'); assert.equal(asked.length, 2); assert.equal(asked[0], 'https://page.example/'); assert.match(asked[1], /^https:\/\/page\.example\/audio\/.+\.mp3$/)
    assert.ok(fs.existsSync(path.join(dir, '.vercel', 'project.json')))   // the project link survives a rebuild
    const again = await buildAndPublish({ db: t.db, layout: t.layout, cfg, toDay: '2026-11-12', now, exec, fetchImpl: async (u) => ({ status: u.endsWith('.mp3') ? 200 : 401 }) })
    assert.equal(again.pub.gate, 'OPEN')
    assert.equal((await publishSite({ dir, cfg: parseConfig({ share: { publish_command: ['upload'] } }), exec })).gate, 'not_checked')
    assert.equal((await publishSite({ dir, cfg, exec, fetchImpl: async () => { throw new Error('offline') } })).gate, 'OPEN')
  } finally { t.cleanup() }
})
