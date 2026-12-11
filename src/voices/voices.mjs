// Voices (assisted grouping of barks by sound): reads and owner actions for the review page and the CLI.
// The grouping itself is classify/voices.py. A voice is a label for "barks that sound alike"; it is not an identification.
import { spawn, execFileSync } from 'node:child_process'
import path from 'node:path'
import { pythonFor, REPO } from '../core/python.mjs'

export class VoiceError extends Error { constructor(status, message) { super(message); this.status = status } }

const jparse = (s, d = null) => { try { return JSON.parse(s) } catch { return d } }
const live = "COALESCE(e.status, '') != 'rejected'"   // barks of rejected episodes do not count anywhere

function evenly(list, n) {
  if (list.length <= n) return list
  return Array.from({ length: n }, (_, i) => list[Math.round(i * (list.length - 1) / (n - 1))])
}

export function listVoices(db, { examples = 5 } = {}) {
  const voices = db.prepare('SELECT * FROM voices WHERE merged_into IS NULL ORDER BY id').all().map((v) => {
    const eps = db.prepare(`SELECT COUNT(DISTINCT d.episode_id) c FROM bark_features b JOIN detections d ON d.id = b.detection_id
                            LEFT JOIN episodes e ON e.id = d.episode_id WHERE b.voice_id = ? AND ${live}`).get(v.id).c
    const rows = db.prepare(`SELECT b.id, b.onset_ms, b.dur_ms, b.voice_conf, d.episode_id FROM bark_features b JOIN detections d ON d.id = b.detection_id
                             LEFT JOIN episodes e ON e.id = d.episode_id WHERE b.voice_id = ? AND b.usable = 1 AND ${live} ORDER BY b.onset_ms`).all(v.id)
    const confs = rows.map((r) => r.voice_conf ?? 0).sort((a, b) => a - b)
    const cut = confs.length ? confs[Math.floor(confs.length * 0.4)] : 0     // examples come from the clearer 60 %
    const good = rows.filter((r) => (r.voice_conf ?? 0) >= cut)
    return { id: v.id, name: v.name, n_barks: v.n_barks, n_episodes: eps, summary: jparse(v.summary_json, {}),
             first_ms: rows[0]?.onset_ms ?? null, last_ms: rows.at(-1)?.onset_ms ?? null,
             examples: evenly(good, examples).map((r) => ({ bark_id: r.id, onset_ms: r.onset_ms, dur_ms: r.dur_ms, episode_id: r.episode_id })) }
  })
  const q = db.prepare(`SELECT COUNT(*) total, SUM(b.voice_id IS NULL) un FROM bark_features b JOIN detections d ON d.id = b.detection_id
                        LEFT JOIN episodes e ON e.id = d.episode_id WHERE b.usable = 1 AND ${live}`).get()
  return { voices, unassigned: q.un ?? 0, total_barks: q.total ?? 0 }
}

const event = (db, action, voiceId, detail, now) => db.prepare('INSERT INTO voice_events (at_ms, action, voice_id, detail_json) VALUES (?, ?, ?, ?)').run(now, action, voiceId, JSON.stringify(detail))
const activeVoice = (db, id) => db.prepare('SELECT * FROM voices WHERE id = ? AND merged_into IS NULL').get(id) ?? (() => { throw new VoiceError(404, `no such voice ${id}`) })()

function refresh(db, ids, now) {
  for (const id of ids) {
    const n = db.prepare(`SELECT COUNT(*) c FROM bark_features b JOIN detections d ON d.id = b.detection_id LEFT JOIN episodes e ON e.id = d.episode_id
                          WHERE b.voice_id = ? AND ${live}`).get(id).c
    db.prepare('UPDATE voices SET n_barks = ?, updated_ms = ? WHERE id = ?').run(n, now, id)
  }
}

export function renameVoice(db, id, name, now = Date.now()) {
  activeVoice(db, id)
  const clean = String(name ?? '').trim().slice(0, 80) || null
  db.prepare('UPDATE voices SET name = ?, updated_ms = ? WHERE id = ?').run(clean, now, id)
  event(db, 'rename', id, { name: clean }, now)
  return { id, name: clean }
}

export function mergeVoices(db, from, into, now = Date.now()) {
  if (from === into) throw new VoiceError(400, 'cannot merge a voice into itself')
  activeVoice(db, from); activeVoice(db, into)
  db.exec('BEGIN IMMEDIATE')
  try {
    const n = db.prepare("UPDATE bark_features SET voice_id = ?, voice_source = 'owner' WHERE voice_id = ?").run(into, from).changes
    db.prepare('UPDATE voices SET merged_into = ?, updated_ms = ? WHERE id = ?').run(into, now, from)
    db.prepare('UPDATE voices SET name = COALESCE(name, (SELECT name FROM voices WHERE id = ?)) WHERE id = ?').run(from, into)
    refresh(db, [into], now); event(db, 'merge', into, { from, barks: Number(n) }, now)
    db.exec('COMMIT')
    return { into, moved: Number(n) }
  } catch (e) { db.exec('ROLLBACK'); throw e }
}

// Move the chosen barks of a voice into a new voice (owner-assigned).
export function splitVoice(db, id, barkIds, now = Date.now()) {
  activeVoice(db, id)
  const ids = [...new Set((barkIds ?? []).map(Number).filter(Number.isInteger))]
  if (!ids.length) throw new VoiceError(400, 'choose at least one bark')
  const own = new Set(db.prepare('SELECT id FROM bark_features WHERE voice_id = ?').all(id).map((r) => r.id))
  const move = ids.filter((b) => own.has(b))
  if (!move.length) throw new VoiceError(400, 'none of those barks are in this voice')
  db.exec('BEGIN IMMEDIATE')
  try {
    const nv = Number(db.prepare('INSERT INTO voices (created_ms, updated_ms) VALUES (?, ?)').run(now, now).lastInsertRowid)
    const set = db.prepare("UPDATE bark_features SET voice_id = ?, voice_source = 'owner' WHERE id = ?")
    for (const b of move) set.run(nv, b)
    refresh(db, [id, nv], now); event(db, 'split', id, { new_voice: nv, barks: move.length }, now)
    db.exec('COMMIT')
    return { new_voice: nv, moved: move.length }
  } catch (e) { db.exec('ROLLBACK'); throw e }
}

function runPython(cfg, layout, args) {
  return new Promise((resolve, reject) => {
    const c = spawn(pythonFor(cfg), ['-I', path.join(REPO, 'classify', 'voices.py'), '--home', layout.home, ...args], { stdio: ['ignore', 'pipe', 'pipe'], env: { PATH: process.env.PATH, HOME: process.env.HOME } })
    let out = '', err = ''
    c.stdout.on('data', (d) => { out += d }); c.stderr.on('data', (d) => { err += d })
    c.on('error', reject)
    c.on('close', (code) => code === 0 ? resolve(out.trim()) : reject(new VoiceError(code === 1 ? 400 : 500, (err.trim().split('\n').pop() || `voices.py exited ${code}`).replace(/^\w*Error: /, ''))))
  })
}

export async function splitVoiceAuto(db, cfg, layout, id) {
  activeVoice(db, id)
  const out = await runPython(cfg, layout, ['split-auto', '--voice', String(id)])
  return JSON.parse(out.split('\n').pop())
}
export const groupBarks = (cfg, layout) => runPython(cfg, layout, ['run']).then((o) => JSON.parse(o.split('\n').pop()))

// ---- a single bark as playable audio (a short WAV cut from the episode excerpt, or from the chunk if there is none) ----
function wav(pcm, rate) {
  const h = Buffer.alloc(44)
  h.write('RIFF', 0); h.writeUInt32LE(36 + pcm.length, 4); h.write('WAVEfmt ', 8); h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20); h.writeUInt16LE(1, 22)
  h.writeUInt32LE(rate, 24); h.writeUInt32LE(rate * 2, 28); h.writeUInt16LE(2, 32); h.writeUInt16LE(16, 34); h.write('data', 36); h.writeUInt32LE(pcm.length, 40)
  return Buffer.concat([h, pcm])
}

export function barkSource(db, layout, barkId) {
  const b = db.prepare(`SELECT b.*, d.episode_id FROM bark_features b JOIN detections d ON d.id = b.detection_id WHERE b.id = ?`).get(barkId)
  if (!b) throw new VoiceError(404, 'no such bark')
  const root = path.resolve(layout.mediaRoot)
  const pre = 0.3, len = Math.min(1.5, b.dur_ms / 1000 + 0.6)
  let f = null, startMs = null
  if (b.episode_id) {
    const ex = db.prepare(`SELECT f.* FROM episodes e JOIN files f ON f.id = e.excerpt_file_id WHERE e.id = ? AND f.deleted_ms IS NULL`).get(b.episode_id)
    if (ex) { f = ex; startMs = jparse(ex.derivation, {})?.window_start_ms ?? ex.span_start_ms }
  }
  if (!f) { f = db.prepare(`SELECT * FROM files WHERE kind = 'chunk_flac' AND deleted_ms IS NULL AND device_id IS ? AND span_start_ms <= ? AND span_end_ms > ?`).get(b.device_id, b.onset_ms, b.onset_ms); startMs = f?.span_start_ms }
  if (!f) throw new VoiceError(404, 'the audio for this bark has been deleted')
  const abs = path.resolve(root, f.path)
  if (!abs.startsWith(root + path.sep)) throw new VoiceError(404, 'no such file')
  return { abs, ss: Math.max(0, (b.onset_ms - startMs) / 1000 - pre), len }
}

export function barkWav(db, layout, barkId) {
  const s = barkSource(db, layout, barkId)
  const rate = 16000
  try {
    const pcm = execFileSync('ffmpeg', ['-v', 'error', '-ss', s.ss.toFixed(3), '-t', s.len.toFixed(3), '-i', s.abs, '-vn', '-ac', '1', '-ar', String(rate), '-f', 's16le', '-'], { maxBuffer: 8_000_000, timeout: 20_000 })
    return wav(pcm, rate)
  } catch (e) { throw new VoiceError(500, 'could not cut the bark') }
}
