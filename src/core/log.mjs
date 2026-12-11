// Structured JSON-lines logging. Credentials can never appear in a log line: registered secret
// values are scrubbed, user:password@ parts of URLs are masked, and any key that looks like a credential is replaced.
import fs from 'node:fs'
import path from 'node:path'

const SECRET_KEY = /token|authorization|password|secret|cookie|signature|x-amz|refresh/i
const secrets = new Set()

// Passwords are registered with minLen 1 (a short password must still never be logged); generic callers keep 8.
export function registerSecret(value, { minLen = 8 } = {}) {
  const v = String(value ?? '').trim()
  if (v.length >= minLen) secrets.add(v)
}

export function scrub(value, depth = 0) {
  if (depth > 6) return '[deep]'
  if (typeof value === 'string') {
    let s = value
    for (const sec of secrets) if (s.includes(sec)) s = s.split(sec).join('[redacted]')
    s = s.replace(/([a-z][a-z0-9+.-]*:\/\/)[^/@\s]*@/gi, '$1[redacted]@')
    s = s.replace(/([?&](?:X-Amz-[A-Za-z-]+|Signature|token|access_token)=)[^&\s"]+/gi, '$1[redacted]')
    return s.replace(/Bearer\s+[A-Za-z0-9._~+/=-]{10,}/g, 'Bearer [redacted]')
  }
  if (Array.isArray(value)) return value.map((v) => scrub(v, depth + 1))
  if (value && typeof value === 'object') {
    const out = {}
    for (const [k, v] of Object.entries(value)) out[k] = SECRET_KEY.test(k) ? '[redacted]' : scrub(v, depth + 1)
    return out
  }
  return value
}

export function makeLogger({ file = null, echo = false, now = Date.now } = {}) {
  if (file) fs.mkdirSync(path.dirname(file), { recursive: true })
  const write = (level, ev, fields = {}) => {
    const line = JSON.stringify(scrub({ t: new Date(now()).toISOString(), level, ev, ...fields }))
    if (file) fs.appendFileSync(file, line + '\n')
    if (echo) console.log(line)
  }
  return {
    info: (ev, f) => write('info', ev, f),
    warn: (ev, f) => write('warn', ev, f),
    error: (ev, f) => write('error', ev, f),
  }
}
