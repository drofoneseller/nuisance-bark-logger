// Single-holder lock (DESIGN 13.1): created with O_EXCL, holds pid, host and start time.
// A lock whose pid is gone on the same host is stale and taken over.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export class LockHeldError extends Error {
  constructor(info) { super(`lock held by pid ${info.pid} on ${info.host} since ${new Date(info.started_ms).toISOString()}`); this.info = info }
}

const pidAlive = (pid) => { try { process.kill(pid, 0); return true } catch (e) { return e.code === 'EPERM' } }

export function readLock(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')) } catch { return null }
}

// Returns the holder info if the lock is live, otherwise null (absent or stale).
export function lockHolder(file, host = os.hostname()) {
  const info = readLock(file)
  if (!info) return fs.existsSync(file) ? { pid: 0, host: 'unknown', started_ms: 0, corrupt: true } : null
  if (info.host === host && !pidAlive(info.pid)) return null
  return info
}

export function acquireLock(file, { label = 'rbl', host = os.hostname(), pid = process.pid, now = Date.now } = {}) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const info = { pid, host, started_ms: now(), label }
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = fs.openSync(file, 'wx', 0o600)
      fs.writeSync(fd, JSON.stringify(info)); fs.fsyncSync(fd); fs.closeSync(fd)
      return { info, release() { const cur = readLock(file); if (cur && cur.pid === pid && cur.host === host) { try { fs.unlinkSync(file) } catch {} } } }
    } catch (e) {
      if (e.code !== 'EEXIST') throw e
      const holder = lockHolder(file, host)
      if (holder) throw new LockHeldError(holder)
      try { fs.unlinkSync(file) } catch {} // stale: take over, then retry O_EXCL
    }
  }
  throw new Error('could not acquire lock')
}
