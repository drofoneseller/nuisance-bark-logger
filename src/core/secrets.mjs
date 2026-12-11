// Per-source secrets (the RTSP password): one file per source, secrets/rtsp-<id>, mode 0600, content is the
// password and nothing else. Never printed, logged or put in the database or config.
import fs from 'node:fs'
import path from 'node:path'

const ID_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/

export function secretPath(layout, id) {
  if (!ID_RE.test(String(id))) throw new Error('invalid source id')
  return path.join(layout.secretsDir, `rtsp-${id}`)
}

export function hasSecret(layout, id) {
  try { return fs.statSync(secretPath(layout, id)).size > 0 } catch { return false }
}

// Returns the password, or throws an error that says what is wrong without including any value.
export function readSecret(layout, id) {
  const file = secretPath(layout, id)
  let st
  try { st = fs.statSync(file) } catch { throw new Error(`no password file for source "${id}"; run: rbl source set-password ${id}`) }
  if (st.mode & 0o077) throw new Error(`password file for source "${id}" is readable by others; run: chmod 600 secrets/rtsp-${id}`)
  const v = fs.readFileSync(file, 'utf8').replace(/\r?\n$/, '')
  if (!v) throw new Error(`password file for source "${id}" is empty; run: rbl source set-password ${id}`)
  return v
}

// Temp file, fsync, rename: a crash never leaves a half-written secret. Mode 0600 from creation.
export function writeSecret(layout, id, value, fsApi = fs) {
  const file = secretPath(layout, id)
  fsApi.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
  const tmp = `${file}.tmp-${process.pid}`
  const fd = fsApi.openSync(tmp, 'wx', 0o600)
  try { fsApi.writeSync(fd, value + '\n'); fsApi.fsyncSync(fd) } finally { fsApi.closeSync(fd) }
  fsApi.chmodSync(tmp, 0o600)
  fsApi.renameSync(tmp, file)
}
