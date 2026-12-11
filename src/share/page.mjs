// rbl share: a small static site for someone outside the household (for example a deputy) to hear the counted
// episodes of a period. One page, one short audio clip per episode, and a password gate that runs on the host
// (written for Vercel; see README "Sharing recordings"). Each clip runs from a few seconds before the first bark
// to a few seconds after the last, cut from the episode's excerpt and re-encoded as MP3 so any browser plays it.
// The clips are listening copies: the evidence is the excerpt whose SHA-256 is listed beside each clip and in the
// manifest. Nothing is uploaded by this command; it only writes a folder.
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { periodFromArgs } from '../report/period.mjs'
import { gatherReport } from '../report/data.mjs'

const run = promisify(execFile)
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]))
const sha256 = (file) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex')
const dur = (ms) => { const s = Math.round(ms / 1000); return s < 60 ? `${s} s` : s < 3600 ? `${Math.floor(s / 60)} min ${s % 60} s` : `${Math.floor(s / 3600)} h ${Math.floor((s % 3600) / 60)} min` }
const clock = (ms, tz) => new Date(ms).toLocaleTimeString('en-US', { timeZone: tz, hour: 'numeric', minute: '2-digit', second: '2-digit' })
const longDay = (day) => new Date(day + 'T12:00:00Z').toLocaleDateString('en-US', { timeZone: 'UTC', weekday: 'long', month: 'long', day: 'numeric', year: 'numeric' })
const stamp = (ms, tz) => new Date(ms).toLocaleString('sv-SE', { timeZone: tz }).replace(/[-:]/g, '').replace(' ', '-')

// The part of the excerpt to play: [episode start - pad, episode end + pad], kept inside the excerpt.
export function clipWindow(ep, excerpt, padMs) {
  const from = Math.max(excerpt.span_start_ms, ep.start_ms - padMs), to = Math.min(excerpt.span_end_ms, ep.end_ms + padMs)
  return to > from ? { from_ms: from, to_ms: to, ss: (from - excerpt.span_start_ms) / 1000, t: (to - from) / 1000 } : null
}

// The folder that gets uploaded. It is reused so the host's project link (.vercel) survives from one upload to the next.
export const siteDir = (layout) => path.join(layout.home, 'share-site')
const GENERATED = ['audio', 'index.html', 'clips.json', 'middleware.js', 'package.json', 'vercel.json', 'robots.txt']

export async function buildSharePage({ db, layout, cfg, flags = {}, now = Date.now(), ffmpeg = 'ffmpeg', replace = false }) {
  const tz = cfg.timezone
  const period = periodFromArgs(flags, tz, now)
  const padMs = Math.max(0, Math.min(60, flags['pad-s'] != null ? Number(flags['pad-s']) || 0 : 5)) * 1000
  const kbps = Math.max(8, Math.min(64, flags.kbps != null ? Number(flags.kbps) || 24 : 24))
  const dir = flags.out ? path.resolve(String(flags.out)) : path.join(layout.reports, `share_${period.fromDay}_${period.toDay}_${new Date(now).toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z')}`)
  if (replace) { for (const n of GENERATED) fs.rmSync(path.join(dir, n), { recursive: true, force: true }) }   // only what this command wrote before
  else if (fs.existsSync(dir) && fs.readdirSync(dir).length) throw new Error(`${dir} is not empty; choose a new --out folder`)
  fs.mkdirSync(path.join(dir, 'audio'), { recursive: true })
  const model = gatherReport({ db, cfg, layout, period, now, thumbs: 0 })
  const getFile = db.prepare('SELECT id, path, sha256, span_start_ms, span_end_ms, deleted_ms FROM files WHERE id = ?')
  const items = [], missing = []
  let bytes = 0
  for (const e of model.episodes) {
    const f = e.excerpt_file_id ? getFile.get(e.excerpt_file_id) : null
    const abs = f && !f.deleted_ms ? path.resolve(layout.mediaRoot, f.path) : null
    const win = abs && fs.existsSync(abs) ? clipWindow(e, f, padMs) : null
    if (!win) { missing.push(e.id); items.push({ e, clip: null }); continue }
    const name = `${stamp(e.start_ms, tz)}-episode-${e.id}.mp3`, out = path.join(dir, 'audio', name)
    await run(ffmpeg, ['-v', 'error', '-nostdin', '-ss', win.ss.toFixed(3), '-t', win.t.toFixed(3), '-i', abs, '-vn', '-ac', '1', '-c:a', 'libmp3lame', '-b:a', `${kbps}k`, '-map_metadata', '-1', '-y', out])
    const size = fs.statSync(out).size; bytes += size
    items.push({ e, clip: { name, bytes: size, sha256: sha256(out), seconds: win.t, source_sha256: f.sha256 } })
  }
  const page = renderSharePage({ model, items, cfg, padMs, now })
  fs.writeFileSync(path.join(dir, 'index.html'), page)
  fs.writeFileSync(path.join(dir, 'middleware.js'), MIDDLEWARE)
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'bark-log-recordings', private: true, type: 'module', dependencies: { '@vercel/functions': '^3' } }, null, 2) + '\n')
  fs.writeFileSync(path.join(dir, 'vercel.json'), JSON.stringify({ framework: null, buildCommand: null, headers: [{ source: '/(.*)', headers: [{ key: 'X-Robots-Tag', value: 'noindex, nofollow, noarchive' }, { key: 'Cache-Control', value: 'private, max-age=0, must-revalidate' }, { key: 'Referrer-Policy', value: 'no-referrer' }] }] }, null, 2) + '\n')
  fs.writeFileSync(path.join(dir, 'robots.txt'), 'User-agent: *\nDisallow: /\n')
  const list = { generated_ms: now, from_day: period.fromDay, to_day: period.toDay, timezone: tz, pad_s: padMs / 1000, clips: items.filter((i) => i.clip).map((i) => ({ episode_id: i.e.id, start_ms: i.e.start_ms, end_ms: i.e.end_ms, file: `audio/${i.clip.name}`, sha256: i.clip.sha256, cut_from_excerpt_sha256: i.clip.source_sha256 })) }
  fs.writeFileSync(path.join(dir, 'clips.json'), JSON.stringify(list, null, 2) + '\n')
  return { dir, period, episodes: model.episodes.length, clips: items.filter((i) => i.clip).length, missing, bytes, kbps, pad_s: padMs / 1000 }
}

export function renderSharePage({ model, items, cfg, padMs, now }) {
  const tz = model.tz ?? cfg.timezone, r = cfg.report ?? {}
  const title = r.title || 'Barking log: recordings'
  const byDay = new Map()
  for (const it of items) { if (!byDay.has(it.e.day)) byDay.set(it.e.day, []); byDay.get(it.e.day).push(it) }
  const total = items.reduce((s, i) => s + i.e.active_ms, 0), barks = items.reduce((s, i) => s + (i.e.barks_est ?? 0), 0)
  const byRule = items.filter((i) => i.e.reviewer === 'rule').length
  const row = ({ e, clip }) => `<li>
<div class="when"><b>${esc(clock(e.start_ms, tz))}</b> to ${esc(clock(e.end_ms, tz))}</div>
<div class="what">${esc(dur(e.active_ms))} of barking${e.duration_ms > e.active_ms + 1500 ? ` over ${esc(dur(e.duration_ms))}` : ''}${e.barks_est != null ? `, about ${e.barks_est} barks` : ''} · ${e.reviewer === 'rule' ? 'accepted by the counting rule' : 'heard and confirmed by the owner'}</div>
${clip ? `<audio controls preload="none" src="audio/${esc(clip.name)}"></audio>
<details><summary>File details</summary><p>Episode ${e.id}. Listening copy: <code>${esc(clip.name)}</code>, ${esc(dur(clip.seconds * 1000))}, SHA-256 <code>${clip.sha256}</code>.<br>Cut from the original recording with SHA-256 <code>${esc(clip.source_sha256)}</code>, which is the file listed for this episode in the evidence manifest.</p></details>` : '<p class="none">The recording for this episode is no longer on file.</p>'}
</li>`
  const days = [...byDay].map(([day, list]) => `<section><h2>${esc(longDay(day))}</h2><p class="sum">${list.length} episode${list.length === 1 ? '' : 's'}, ${esc(dur(list.reduce((s, i) => s + i.e.active_ms, 0)))} of barking</p><ol>${list.map(row).join('\n')}</ol></section>`).join('\n')
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow, noarchive"><title>${esc(title)}</title>
<style>
body{font:16px/1.5 system-ui,-apple-system,Segoe UI,Roboto,sans-serif;max-width:760px;margin:0 auto;padding:20px;color:#1b1f24;background:#fff}
h1{font-size:24px;margin:0 0 4px} h2{font-size:18px;margin:28px 0 0;border-top:2px solid #1b1f24;padding-top:10px}
.meta,.sum,.what{color:#4a5560} .sum{margin:0 0 6px} ol{list-style:none;padding:0;margin:0} li{padding:12px 0;border-bottom:1px solid #d8dde3}
audio{width:100%;margin-top:6px} details{font-size:13px;color:#4a5560} code{word-break:break-all;font-size:12px} .box{background:#f3f5f7;border-radius:8px;padding:12px 16px;margin:14px 0}
.none{color:#9a2a2a;margin:6px 0 0}
@media (prefers-color-scheme:dark){body{background:#14171a;color:#e6e9ec}h2{border-color:#e6e9ec}.meta,.sum,.what,details{color:#a7b0b9}li{border-color:#333a41}.box{background:#1f2428}}
</style></head><body>
<h1>${esc(title)}</h1>
<p class="meta">${r.location ? esc(r.location) + ' · ' : ''}${esc(longDay(model.period.fromDay))} to ${esc(longDay(model.period.toDay))}${r.prepared_by ? ' · prepared by ' + esc(r.prepared_by) : ''}</p>
<div class="box"><b>${items.length} barking episode${items.length === 1 ? '' : 's'}</b>, ${esc(dur(total))} of barking, about ${barks.toLocaleString('en-US')} barks (an estimate).
Press play on any entry to hear it. Each recording starts ${padMs / 1000} seconds before the first bark of the episode and ends ${padMs / 1000} seconds after the last, with nothing removed in between, so quiet pauses inside an episode are included.</div>
${days || '<p>No barking episodes were counted in this period.</p>'}
<h2>About these recordings</h2>
<p>The recordings come from one fixed microphone on the owner's property, logged automatically around the clock. Times are from the clock of the computer that ran the logger, shown in local time (${esc(tz)}). An episode is a run of barking with pauses of under a minute.</p>
<p>${byRule ? `Of the ${items.length} episodes here, the owner listened to and confirmed ${items.length - byRule}; the other ${byRule} were accepted by a fixed rule${model.rule ? ` (more than ${model.rule.confirmMinS} seconds of detected barking${model.rule.minBarks ? ` and at least ${model.rule.minBarks} separate barks` : ''})` : ''} without a listen. Each entry says which.` : 'The owner listened to and confirmed every episode here.'} The microphone hears every dog within range; the recordings show barking that was audible there, not which property a dog belongs to.</p>
<p>These are listening copies in MP3 format. The original recording of each episode is kept unchanged; its SHA-256 fingerprint is shown under “File details” and matches the evidence manifest that accompanies the printed report. Page made ${esc(new Date(now).toLocaleString('en-US', { timeZone: tz, dateStyle: 'long', timeStyle: 'short' }))}.</p>
</body></html>
`
}

// The password gate. It fails closed: with no user name and password configured on the host, nothing is served.
export const MIDDLEWARE = `// Password gate for every request, including the audio files. Set PAGE_USER and PAGE_PASSWORD as environment
// variables on the host; they are never written into this folder.
import { next } from '@vercel/functions'

function same(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false
  let diff = a.length ^ b.length
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i % (b.length || 1))
  return diff === 0
}

export default function middleware(request) {
  const user = process.env.PAGE_USER, pass = process.env.PAGE_PASSWORD
  if (!user || !pass) return new Response('This page is not set up yet.', { status: 503, headers: { 'Cache-Control': 'no-store' } })
  const header = request.headers.get('authorization') || ''
  if (header.startsWith('Basic ')) {
    try {
      const text = atob(header.slice(6)), i = text.indexOf(':')
      if (i > 0 && same(text.slice(0, i), user) && same(text.slice(i + 1), pass)) return next()
    } catch {}
  }
  return new Response('A user name and password are needed to hear these recordings.', { status: 401, headers: { 'WWW-Authenticate': 'Basic realm="Recordings", charset="UTF-8"', 'Cache-Control': 'no-store' } })
}
`

// Upload the site folder with the owner's configured command, then check that the page turns away a visitor who has
// no password. Returns { gate: 'closed' | 'not_checked' | 'OPEN', ... }; the caller must shout if it is not 'closed'.
export async function publishSite({ dir, cfg, exec = run, fetchImpl = fetch }) {
  const cmd = cfg.share?.publish_command
  if (!Array.isArray(cmd) || !cmd.length || cmd.some((c) => typeof c !== 'string')) throw new Error('publishing is not set up: share.publish_command is missing in config.json (see "Sharing recordings" in the README)')
  if (!fs.existsSync(path.join(dir, 'middleware.js')) || !fs.existsSync(path.join(dir, 'index.html'))) throw new Error(`${dir} does not hold a generated page`)
  const { stdout } = await exec(cmd[0], cmd.slice(1), { cwd: dir, maxBuffer: 16 * 1024 * 1024, timeout: 30 * 60_000 })
  const url = String(cfg.share?.url ?? '').trim().replace(/\/+$/, '')
  const out = { output: String(stdout ?? '').trim().split('\n').slice(-2).join('\n'), url: url || null, gate: 'not_checked', checked: [] }
  if (!url) return out
  let first = null
  try { first = JSON.parse(fs.readFileSync(path.join(dir, 'clips.json'), 'utf8')).clips?.[0]?.file ?? null } catch {}
  for (const u of [url + '/', first ? `${url}/${first}` : null].filter(Boolean)) {
    let status = 0
    try { status = (await fetchImpl(u, { redirect: 'manual', headers: { 'cache-control': 'no-cache' } })).status } catch {}
    out.checked.push({ url: u, status })
  }
  out.gate = out.checked.every((c) => c.status === 401) ? 'closed' : 'OPEN'
  return out
}

// Build the page for the share.days days ending on toDay into the reused site folder, and upload it.
export async function buildAndPublish({ db, layout, cfg, toDay, now = Date.now(), exec, fetchImpl, ffmpeg }) {
  const cmd = cfg.share?.publish_command   // refuse before building anything when publishing is not set up
  if (!Array.isArray(cmd) || !cmd.length) throw new Error('publishing is not set up: share.publish_command is missing in config.json (see "Sharing recordings" in the README)')
  const days = Math.max(1, Math.min(400, Math.floor(Number(cfg.share?.days)) || 7))
  const built = await buildSharePage({ db, layout, cfg, flags: { days, ...(toDay ? { to: toDay } : {}), out: siteDir(layout) }, now, replace: true, ...(ffmpeg ? { ffmpeg } : {}) })
  const pub = await publishSite({ dir: built.dir, cfg, ...(exec ? { exec } : {}), ...(fetchImpl ? { fetchImpl } : {}) })
  return { built, pub }
}
