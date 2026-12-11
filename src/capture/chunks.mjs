// Capture chunks: ffmpeg writes chunk-NNNNNN.flac files; this watches the
// directory, records each chunk's wall-clock start (file creation time) and end (the next chunk's
// start, or the last audio of the session for the final chunk), and registers closed chunks.
import fs from 'node:fs'
import path from 'node:path'
import { execFile, execFileSync } from 'node:child_process'
import { promisify } from 'node:util'
import { registerExisting } from '../core/files.mjs'

const pexec = promisify(execFile)
const CHUNK = /^chunk-(\d{6})\.flac$/
export const VIDEO = /^video-(\d{6})\.mp4$/

// ffmpeg output arguments for the segment muxer (passed to startTranscoding as `output`).
export function segmentOutputArgs(dir, chunkSeconds) {
  return ['-f', 'segment', '-segment_time', String(chunkSeconds), '-segment_format', 'flac', '-reset_timestamps', '1', '-y', path.join(dir, 'chunk-%06d.flac')]
}

// The same for the optional video output: the stream is copied as it arrives into MP4 files cut at key frames.
export function videoSegmentArgs(dir, chunkSeconds, tag = null) {
  return ['-map', '0:v:0', '-an', '-c:v', 'copy', ...(tag ? ['-tag:v', tag] : []), '-f', 'segment', '-segment_time', String(chunkSeconds), '-segment_format', 'mp4', '-reset_timestamps', '1', '-y', path.join(dir, 'video-%06d.mp4')]
}

// Streamed FLAC headers carry no reliable duration, so count decoded samples (mono s16le at the chunk's native rate).
export async function chunkSamples(file) {
  try {
    const { stdout } = await pexec('ffmpeg', ['-v', 'error', '-i', file, '-f', 's16le', '-'], { encoding: 'buffer', maxBuffer: 256 * 1024 * 1024 })
    return stdout.length / 2
  } catch { return null }
}

// True if some process still has the file open (ffmpeg writes its last chunk when it exits, which
// can be many seconds after the last visible write). null if lsof is unavailable.
export function isOpenByAnyone(file) {
  try { return execFileSync('lsof', ['-t', '--', file], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim().length > 0 } catch (e) {
    return e.code === 'ENOENT' ? null : false // lsof exits 1 when nothing has it open
  }
}

// A chunk may still be written by ffmpeg for a moment after its successor appears or the session
// ends (live test 2026-11-11: a chunk was registered 8 s before ffmpeg finished). Register only
// when the file has not changed for quietMs.
export async function waitStable(file, { quietMs = 2500, maxMs = 0, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) } = {}) {
  const t0 = Date.now()
  for (;;) {
    let st; try { st = fs.statSync(file) } catch { return false }
    if (Date.now() - st.mtimeMs >= quietMs && isOpenByAnyone(file) !== true) {
      await sleep(Math.min(quietMs, 500))
      const again = fs.statSync(file)
      if (again.size === st.size && again.mtimeMs === st.mtimeMs) return true
    }
    if (Date.now() - t0 >= maxMs) return false
    await sleep(100)
  }
}

export class ChunkWatcher {
  constructor({ dir, db, mediaRoot, deviceId, sessionId, now = Date.now, log, quietMs = 2500, source = 'local', pattern = CHUNK, kind = 'chunk_flac' }) {
    Object.assign(this, { dir, db, mediaRoot, deviceId, sessionId, now, log, quietMs, source, pattern, kind })
    this.seen = new Map()      // index -> { file, startMs }
    this.registered = new Set()
  }

  scan() {
    let names = []
    try { names = fs.readdirSync(this.dir) } catch { return }
    for (const n of names) {
      const m = n.match(this.pattern); if (!m) continue
      const idx = Number(m[1])
      if (this.seen.has(idx)) continue
      const file = path.join(this.dir, n)
      let st; try { st = fs.statSync(file) } catch { continue }
      this.seen.set(idx, { file, startMs: Math.round(st.birthtimeMs || st.ctimeMs) })
    }
  }

  // Register every chunk that is closed. `final` closes the last one too, ending at `endMs`.
  async flush({ final = false, endMs = this.now() } = {}) {
    this.scan()
    const idxs = [...this.seen.keys()].sort((a, b) => a - b)
    for (let i = 0; i < idxs.length; i++) {
      const idx = idxs[i]
      if (this.registered.has(idx)) continue
      const isLast = i === idxs.length - 1
      if (isLast && !final) continue
      const c = this.seen.get(idx)
      if (!(await waitStable(c.file, { quietMs: this.quietMs, maxMs: final ? 30_000 : 0 }))) continue // still being written; try again next round
      const end = isLast ? Math.max(endMs, c.startMs) : this.seen.get(idxs[i + 1]).startMs
      const rel = path.relative(this.mediaRoot, c.file)
      try {
        await registerExisting({
          db: this.db, file: c.file, storedPath: rel, now: this.now,
          meta: { kind: this.kind, deviceId: this.deviceId, sessionId: this.sessionId, chunkIndex: idx, spanStartMs: c.startMs, spanEndMs: end, mediaSamples: this.kind === 'chunk_flac' ? await chunkSamples(c.file) : null, source: this.source, retention: 'buffer' },
        })
        this.registered.add(idx)
      } catch (e) { this.log?.error('chunk_register_failed', { chunk: idx, message: String(e.message).slice(0, 200) }) }
    }
  }
}

// After a crash, chunks that were never registered are still on disk. Register them (span
// estimated from file times) so they are hashed and listed.
export async function adoptOrphans({ db, mediaRoot, now = Date.now, log }) {
  const known = new Set(db.prepare('SELECT path FROM files').all().map((r) => r.path))
  let n = 0
  const walk = async (dir) => {
    let ents = []; try { ents = fs.readdirSync(dir, { withFileTypes: true }) } catch { return }
    for (const e of ents) {
      const p = path.join(dir, e.name)
      if (e.isDirectory()) await walk(p)
      // An unregistered video file is the one ffmpeg was writing when the daemon died: it has no index and cannot be played.
      else if (VIDEO.test(e.name) && !known.has(path.relative(mediaRoot, p))) { try { fs.unlinkSync(p); log?.warn('orphan_video_removed', { file: e.name }) } catch {} }
      else if (CHUNK.test(e.name) && !known.has(path.relative(mediaRoot, p))) {
        const st = fs.statSync(p)
        const parts = path.relative(mediaRoot, p).split(path.sep) // media/Y/M/D/<device>/<session>/chunk
        const sid = Number(parts[parts.length - 2]), did = Number(parts[parts.length - 3])
        const sess = Number.isFinite(sid) ? db.prepare('SELECT id, device_id FROM sessions WHERE id = ?').get(sid) : null
        const dev = sess ? db.prepare('SELECT source FROM devices WHERE id = ?').get(sess.device_id) : null
        try {
          await registerExisting({ db, file: p, storedPath: path.relative(mediaRoot, p), now, meta: { kind: 'chunk_flac', deviceId: sess?.device_id ?? (db.prepare('SELECT id FROM devices WHERE id = ?').get(did)?.id ?? null), sessionId: sess?.id ?? null, chunkIndex: Number(e.name.match(CHUNK)[1]), spanStartMs: Math.round(st.birthtimeMs), spanEndMs: Math.round(st.mtimeMs), mediaSamples: await chunkSamples(p), source: dev?.source === 'ring' ? 'live' : 'local', retention: 'buffer' } })
          n++
        } catch (err) { log?.error('orphan_register_failed', { message: String(err.message).slice(0, 200) }) }
      }
    }
  }
  await walk(path.join(mediaRoot, 'media'))
  if (n) log?.warn('orphan_chunks_adopted', { count: n })
  return n
}
