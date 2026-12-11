// Write-once file registry (DESIGN 9): temp name, fsync, rename, directory fsync, chmod 0444,
// SHA-256 computed while writing and verified by re-reading, and a `files` row.
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { pipeline } from 'node:stream/promises'

export function sha256File(file) {
  return new Promise((resolve, reject) => {
    const h = crypto.createHash('sha256')
    fs.createReadStream(file).on('data', (d) => h.update(d)).on('end', () => resolve(h.digest('hex'))).on('error', reject)
  })
}

function fsyncDir(dir) { const fd = fs.openSync(dir, 'r'); try { fs.fsyncSync(fd) } finally { fs.closeSync(fd) } }

const INSERT = `INSERT INTO files (kind, path, sha256, bytes, created_ms, device_id, session_id, chunk_index, span_start_ms,
  span_end_ms, media_start_smp, media_samples, source, derived_from, derivation, retention)
  VALUES (@kind, @path, @sha256, @bytes, @created_ms, @device_id, @session_id, @chunk_index, @span_start_ms,
  @span_end_ms, @media_start_smp, @media_samples, @source, @derived_from, @derivation, @retention)`

function row(meta, relPath, sha256, bytes, now) {
  return {
    kind: meta.kind, path: relPath, sha256, bytes, created_ms: now(),
    device_id: meta.deviceId ?? null, session_id: meta.sessionId ?? null, chunk_index: meta.chunkIndex ?? null,
    span_start_ms: meta.spanStartMs ?? null, span_end_ms: meta.spanEndMs ?? null,
    media_start_smp: meta.mediaStartSmp ?? null, media_samples: meta.mediaSamples ?? null,
    source: meta.source ?? null, derived_from: meta.derivedFrom ? JSON.stringify(meta.derivedFrom) : null,
    derivation: meta.derivation ? (typeof meta.derivation === 'string' ? meta.derivation : JSON.stringify(meta.derivation)) : null,
    retention: meta.retention ?? 'buffer',
  }
}

// Opens a registered write. Returns { write(buf), finish(meta) -> {id, path, sha256, bytes}, abort() }.
// `rel` is relative to `root`; the files row stores `relBase`-relative path (default: rel).
export function beginWrite({ db, root, rel, now = Date.now, storedPath = rel }) {
  const dest = path.join(root, rel)
  fs.mkdirSync(path.dirname(dest), { recursive: true })
  if (fs.existsSync(dest)) throw new Error(`refusing to overwrite existing file ${rel}`)
  const tmp = `${dest}.tmp-${process.pid}-${Date.now()}`
  const fd = fs.openSync(tmp, 'wx', 0o644)
  const hash = crypto.createHash('sha256')
  let bytes = 0
  return {
    tmp, dest,
    write(buf) { fs.writeSync(fd, buf); hash.update(buf); bytes += buf.length },
    abort() { try { fs.closeSync(fd) } catch {} try { fs.unlinkSync(tmp) } catch {} },
    async finish(meta) {
      fs.fsyncSync(fd); fs.closeSync(fd)
      const sha = hash.digest('hex')
      fs.renameSync(tmp, dest)
      fsyncDir(path.dirname(dest))
      fs.chmodSync(dest, 0o444)
      const again = await sha256File(dest)
      if (again !== sha) throw new Error(`verification failed for ${rel}: re-read hash differs`)
      const r = db.prepare(INSERT).run(row(meta, storedPath, sha, bytes, now))
      return { id: Number(r.lastInsertRowid), path: storedPath, abs: dest, sha256: sha, bytes }
    },
  }
}

// Write a whole buffer or readable stream.
export async function writeRegistered({ db, root, rel, data, meta, now, storedPath }) {
  const w = beginWrite({ db, root, rel, now, storedPath })
  try {
    if (Buffer.isBuffer(data) || typeof data === 'string') w.write(Buffer.from(data))
    else for await (const chunk of data) w.write(chunk)
  } catch (e) { w.abort(); throw e }
  return w.finish(meta)
}

// Register a file that something else already wrote completely (for example an ffmpeg chunk):
// hash it, make it read-only and add the row. The file is verified by hashing twice.
export async function registerExisting({ db, file, storedPath, meta, now = Date.now }) {
  const sha = await sha256File(file)
  fs.chmodSync(file, 0o444)
  const fd = fs.openSync(file, 'r'); try { fs.fsyncSync(fd) } finally { fs.closeSync(fd) }
  if ((await sha256File(file)) !== sha) throw new Error(`verification failed for ${file}`)
  const bytes = fs.statSync(file).size
  const r = db.prepare(INSERT).run(row(meta, storedPath, sha, bytes, now))
  return { id: Number(r.lastInsertRowid), path: storedPath, abs: file, sha256: sha, bytes }
}

export { pipeline }
