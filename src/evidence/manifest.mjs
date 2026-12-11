// Evidence manifest: every confirmed episode of a period with its files (chunk audio, excerpt, spectrogram), the SHA-256
// and size of each, times, source id, software version, and a hash of the manifest itself. `rbl verify` re-hashes.
//
// Manifest hash: SHA-256 of the manifest as canonical JSON (keys sorted at every level, no whitespace, UTF-8) with the
// field "manifest_sha256" left out. Anyone can recompute it: parse the file, delete that field, serialise canonically, hash.
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { sha256File } from '../core/files.mjs'
import { REPO } from '../core/python.mjs'

export const MANIFEST_VERSION = 1

export function canonical(v) {
  if (v === null || typeof v !== 'object') return JSON.stringify(v)
  if (Array.isArray(v)) return '[' + v.map(canonical).join(',') + ']'
  return '{' + Object.keys(v).filter((k) => v[k] !== undefined).sort().map((k) => JSON.stringify(k) + ':' + canonical(v[k])).join(',') + '}'
}

export function manifestHash(m) {
  const { manifest_sha256, ...rest } = m
  return crypto.createHash('sha256').update(canonical(rest), 'utf8').digest('hex')
}

export function softwareInfo() {
  let version = null, git = null
  try { version = JSON.parse(fs.readFileSync(path.join(REPO, 'package.json'), 'utf8')).version } catch {}
  try { git = execFileSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: REPO, stdio: ['ignore', 'pipe', 'ignore'], timeout: 3000 }).toString().trim() || null } catch {}
  return { name: 'nuisance-bark-logger', version, git_commit: git }
}

const fmtLocal = (ms, tz) => new Intl.DateTimeFormat('sv-SE', { timeZone: tz, dateStyle: 'short', timeStyle: 'medium' }).format(new Date(ms)).replace(' ', 'T')

async function fileEntry(layout, f, role) {
  const abs = path.resolve(layout.mediaRoot, f.path)
  let integrity = 'ok'
  try {
    const st = fs.statSync(abs)
    const now = await sha256File(abs)
    if (now !== f.sha256 || st.size !== f.bytes) integrity = 'mismatch'
  } catch { integrity = 'missing' }
  return { role, id: f.id, kind: f.kind, path: f.path, sha256: f.sha256, bytes: f.bytes, span_start_ms: f.span_start_ms, span_end_ms: f.span_end_ms, integrity_at_build: integrity }
}

// period: { fromMs, toMs (exclusive), fromDay, toDay (inclusive, YYYY-MM-DD local) }
export async function buildManifest({ db, layout, cfg, period, now = Date.now() }) {
  const pad = cfg.episodes.pad_s * 1000
  const eps = db.prepare(`SELECT e.*, d.source_device_id AS source_id FROM episodes e LEFT JOIN devices d ON d.id = e.device_id
                          WHERE e.status = 'confirmed' AND e.start_ms >= ? AND e.start_ms < ? ORDER BY e.start_ms`).all(period.fromMs, period.toMs)
  const episodes = []
  const models = new Set()
  for (const e of eps) {
    const files = []
    const chunks = db.prepare(`SELECT * FROM files WHERE kind = 'chunk_flac' AND device_id IS ? AND deleted_ms IS NULL AND span_end_ms > ? AND span_start_ms < ? ORDER BY span_start_ms`)
      .all(e.device_id, e.start_ms - pad, e.end_ms + pad)
    for (const c of chunks) files.push(await fileEntry(layout, c, 'chunk'))
    const ex = e.excerpt_file_id ? db.prepare('SELECT * FROM files WHERE id = ?').get(e.excerpt_file_id) : null
    if (ex) {
      files.push(await fileEntry(layout, ex, 'excerpt'))
      const sp = db.prepare("SELECT * FROM files WHERE kind = 'spectrogram' AND json_extract(derived_from, '$[0]') = ? ORDER BY id DESC LIMIT 1").get(ex.id)
      if (sp) files.push(await fileEntry(layout, sp, 'spectrogram'))
    }
    const rv = db.prepare('SELECT id, decision, reviewer, decided_ms, played_s FROM reviews WHERE episode_id = ? ORDER BY id DESC LIMIT 1').get(e.id)
    for (const r of db.prepare('SELECT DISTINCT model_sha256 FROM detections WHERE episode_id = ?').all(e.id)) models.add(r.model_sha256)
    episodes.push({
      id: e.id, source_id: e.source_id ?? null,
      start_ms: e.start_ms, end_ms: e.end_ms, start_utc: new Date(e.start_ms).toISOString(), end_utc: new Date(e.end_ms).toISOString(),
      start_local: fmtLocal(e.start_ms, cfg.timezone), end_local: fmtLocal(e.end_ms, cfg.timezone),
      duration_ms: e.duration_ms ?? e.end_ms - e.start_ms, active_ms: e.active_ms, barks_est: e.barks_est, peak_score: e.peak_score,
      review: rv ? { review_id: rv.id, decision: rv.decision, reviewer: rv.reviewer, decided_ms: rv.decided_ms, decided_utc: new Date(rv.decided_ms).toISOString(), played_s: rv.played_s } : null,
      files,
    })
  }
  const unique = new Map()
  for (const e of episodes) for (const f of e.files) unique.set(f.path, f)
  const m = {
    manifest_version: MANIFEST_VERSION,
    generated_utc: new Date(now).toISOString(),
    software: { ...softwareInfo(), classifier_model_sha256: [...models].sort() },
    timezone: cfg.timezone,
    period: { from_day: period.fromDay, to_day: period.toDay, from_ms: period.fromMs, to_ms: period.toMs, note: 'episodes whose start lies in [from_ms, to_ms); to_day is the last local day included' },
    sources: [...new Set(episodes.map((e) => e.source_id).filter(Boolean))].sort(),
    counts: { episodes: episodes.length, files: unique.size, bytes: [...unique.values()].reduce((a, f) => a + f.bytes, 0), problems_at_build: [...unique.values()].filter((f) => f.integrity_at_build !== 'ok').length },
    hash_algorithm: 'sha256 of canonical JSON (sorted keys, no whitespace) of this document without the field manifest_sha256',
    episodes,
  }
  m.manifest_sha256 = manifestHash(m)
  return m
}

export function writeManifest(m, dir) {
  fs.mkdirSync(dir, { recursive: true })
  const file = path.join(dir, 'manifest.json')
  fs.writeFileSync(file, JSON.stringify(m, null, 2) + '\n')
  const sums = new Map()
  for (const e of m.episodes) for (const f of e.files) sums.set(f.path, f.sha256)
  fs.writeFileSync(path.join(dir, 'SHA256SUMS'), [...sums].sort().map(([p, h]) => `${h}  ${p}`).join('\n') + (sums.size ? '\n' : ''))
  return file
}

// Re-hash every file in a manifest. root: the folder the paths are relative to (the media root).
// -> { ok, manifestOk, expected, actual, checked, problems: [{ path, problem, ... }] }
export async function verifyManifest(file, { root }) {
  const m = JSON.parse(fs.readFileSync(file, 'utf8'))
  const actual = manifestHash(m)
  const problems = []
  const manifestOk = actual === m.manifest_sha256
  if (!manifestOk) problems.push({ path: path.basename(file), problem: 'manifest hash does not match: the manifest was changed after it was written' })
  const seen = new Set()
  let checked = 0
  const rootAbs = path.resolve(root)
  for (const e of m.episodes ?? []) for (const f of e.files ?? []) {
    if (seen.has(f.path)) continue
    seen.add(f.path)
    const abs = path.resolve(rootAbs, f.path)
    if (!abs.startsWith(rootAbs + path.sep)) { problems.push({ path: f.path, problem: 'path leaves the media folder', episode: e.id }); continue }
    let st
    try { st = fs.statSync(abs) } catch { problems.push({ path: f.path, problem: 'missing', episode: e.id, role: f.role }); continue }
    checked++
    if (st.size !== f.bytes) { problems.push({ path: f.path, problem: `size differs (manifest ${f.bytes}, file ${st.size})`, episode: e.id, role: f.role }); continue }
    const h = await sha256File(abs)
    if (h !== f.sha256) problems.push({ path: f.path, problem: 'SHA-256 differs', expected: f.sha256, actual: h, episode: e.id, role: f.role })
  }
  return { ok: problems.length === 0, manifestOk, expected: m.manifest_sha256, actual, checked, files: seen.size, episodes: (m.episodes ?? []).length, problems, manifest: m }
}
