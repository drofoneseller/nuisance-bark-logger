// The review page server (DESIGN 11, 17). Loopback only by default and without a login; a bind on any
// other interface is refused unless a password hash is configured, and then needs a session cookie and
// a CSRF token. No CORS. State-changing calls must be JSON.
import http from 'node:http'
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { fileURLToPath } from 'node:url'
import * as api from './api.mjs'
import * as vc from '../voices/voices.mjs'
import { coverageForDay } from './api.mjs'
import { statsFor } from './stats.mjs'
import { historyFor } from './history.mjs'
import { ruleFor, decidesAll } from '../daemon/autoreview.mjs'

const STATIC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), 'static')
const STATIC_FILES = new Set(['index.html', 'app.js', 'style.css'])
const LOOPBACK = new Set(['127.0.0.1', '::1', 'localhost'])

export const isLoopback = (bind) => LOOPBACK.has(bind)

export function hashPassword(password) {
  const salt = crypto.randomBytes(16)
  return `scrypt$${salt.toString('hex')}$${crypto.scryptSync(password, salt, 32).toString('hex')}`
}
export function checkPassword(password, stored) {
  const [alg, salt, hash] = String(stored ?? '').split('$')
  if (alg !== 'scrypt' || !salt || !hash) return false
  const got = crypto.scryptSync(String(password), Buffer.from(salt, 'hex'), 32)
  const want = Buffer.from(hash, 'hex')
  return got.length === want.length && crypto.timingSafeEqual(got, want)
}

// Throws if the configured bind is not allowed.
export function assertBindAllowed(review) {
  const bind = review.bind
  if (isLoopback(bind)) return
  if (!review.password_hash) throw new Error(`refusing to serve the review page on ${bind} without a password: set review.password_hash in config.json (or keep 127.0.0.1 and use SSH port forwarding)`)
}

export async function startUi({ db, layout, cfg, getStatus = () => ({}), ctl = {}, now = Date.now, bind = cfg.review.bind, port = cfg.review.port }) {
  assertBindAllowed({ ...cfg.review, bind })
  const authOn = !isLoopback(bind)
  const sessions = new Map() // cookie -> csrf
  const rateWindow = []

  const send = (res, status, obj) => {
    const body = JSON.stringify(obj)
    res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'content-length': Buffer.byteLength(body) })
    res.end(body)
  }
  const readJson = (req) => new Promise((resolve, reject) => {
    if (!/^application\/json\b/i.test(req.headers['content-type'] ?? '')) return reject(new api.HttpError(415, 'JSON required'))
    let n = 0; const parts = []
    req.on('data', (c) => { n += c.length; if (n > 1_000_000) { reject(new api.HttpError(413, 'too large')); req.destroy() } else parts.push(c) })
    req.on('end', () => { try { resolve(parts.length ? JSON.parse(Buffer.concat(parts)) : {}) } catch { reject(new api.HttpError(400, 'bad JSON')) } })
    req.on('error', reject)
  })
  const cookieOf = (req) => /(?:^|;\s*)rbl_session=([a-f0-9]+)/.exec(req.headers.cookie ?? '')?.[1]

  const hostOk = (req) => {
    if (authOn) return true
    const host = String(req.headers.host ?? '').replace(/:\d+$/, '').replace(/^\[|\]$/g, '')
    return LOOPBACK.has(host)
  }

  const server = http.createServer(async (req, res) => {
    try {
      if (!hostOk(req)) throw new api.HttpError(403, 'bad host')
      const url = new URL(req.url, 'http://x')
      const p = url.pathname
      if (req.method === 'GET' && (p === '/' || STATIC_FILES.has(p.slice(1)))) {
        const name = p === '/' ? 'index.html' : p.slice(1)
        const buf = fs.readFileSync(path.join(STATIC, name))
        res.writeHead(200, { 'content-type': api.mimeFor(name), 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'content-security-policy': "default-src 'self'; img-src 'self' data:; media-src 'self'; style-src 'self'; script-src 'self'" })
        return res.end(buf)
      }
      if (!p.startsWith('/api/')) throw new api.HttpError(404, 'not found')

      // authentication (only when not loopback)
      let csrf = null
      if (authOn) {
        if (req.method === 'POST' && p === '/api/login') {
          const t = now(); while (rateWindow.length && t - rateWindow[0] > 60_000) rateWindow.shift()
          if (rateWindow.length >= 10) throw new api.HttpError(429, 'too many attempts')
          rateWindow.push(t)
          const body = await readJson(req)
          if (!checkPassword(body.password, cfg.review.password_hash)) throw new api.HttpError(401, 'wrong password')
          const id = crypto.randomBytes(24).toString('hex'), tok = crypto.randomBytes(24).toString('hex')
          sessions.set(id, tok)
          res.setHeader('set-cookie', `rbl_session=${id}; HttpOnly; SameSite=Strict; Path=/`)
          return send(res, 200, { ok: true, csrf: tok })
        }
        const sid = cookieOf(req)
        csrf = sid ? sessions.get(sid) : null
        if (!csrf) throw new api.HttpError(401, 'login required')
        if (req.method === 'POST' && req.headers['x-csrf-token'] !== csrf) throw new api.HttpError(403, 'bad CSRF token')
        if (p === '/api/session') return send(res, 200, { csrf })
      } else if (p === '/api/session') return send(res, 200, { csrf: null })

      const m = (re) => re.exec(p)
      let x
      if (req.method === 'GET' && p === '/api/status') {
        return send(res, 200, { ...getStatus(), timezone: cfg.timezone, counts: api.tabCounts(db), auto: (() => { const r = ruleFor(cfg); return { enabled: r.enabled, decides_all: decidesAll(r), count_over_s: r.confirmMinS, min_barks: r.minBarks } })(), ui_version: api.UI_VERSION, review: { required_note: 'no minimum listening time; what was played is recorded' } })
      }
      if (req.method === 'GET' && p === '/api/episodes') {
        const q = Object.fromEntries(url.searchParams)
        return send(res, 200, { episodes: api.listEpisodes(db, q), counts: api.tabCounts(db) })
      }
      if (req.method === 'GET' && (x = m(/^\/api\/episodes\/(\d+)$/))) return send(res, 200, api.getEpisode(db, Number(x[1]), cfg))
      if ((req.method === 'GET' || req.method === 'HEAD') && (x = m(/^\/api\/episodes\/(\d+)\/(audio|spectrogram\.png)$/))) {
        const ep = api.getEpisode(db, Number(x[1]), cfg)
        const fid = x[2] === 'audio' ? ep.excerpt?.file_id : ep.excerpt?.spectrogram_file_id
        if (!fid) throw new api.HttpError(404, 'not rendered yet')
        const f = api.resolveFile(db, layout, fid)
        return api.sendFile(req, res, f.abs, f.size, api.mimeFor(f.abs))
      }
      if ((req.method === 'GET' || req.method === 'HEAD') && (x = m(/^\/api\/video\/(\d+)$/))) {
        const f = api.resolveFile(db, layout, Number(x[1]), { onlyKinds: new Set(['chunk_video']) })
        return api.sendFile(req, res, f.abs, f.size, 'video/mp4')
      }
      if (req.method === 'POST' && (x = m(/^\/api\/episodes\/(\d+)\/review$/))) {
        return send(res, 200, api.submitReview(db, cfg, Number(x[1]), await readJson(req), now()))
      }
      if ((req.method === 'GET' || req.method === 'HEAD') && (x = m(/^\/api\/files\/(\d+)$/))) {
        const f = api.resolveFile(db, layout, Number(x[1]))
        return api.sendFile(req, res, f.abs, f.size, api.mimeFor(f.abs))
      }
      if (req.method === 'GET' && p === '/api/voices') return send(res, 200, vc.listVoices(db))
      if (req.method === 'POST' && p === '/api/voices/run') { await readJson(req); return send(res, 200, await vc.groupBarks(cfg, layout)) }
      if (req.method === 'POST' && (x = m(/^\/api\/voices\/(\d+)\/(name|merge|split)$/))) {
        const id = Number(x[1]), body = await readJson(req)
        if (x[2] === 'name') return send(res, 200, vc.renameVoice(db, id, body.name, now()))
        if (x[2] === 'merge') return send(res, 200, vc.mergeVoices(db, id, Number(body.into), now()))
        return send(res, 200, body.auto ? await vc.splitVoiceAuto(db, cfg, layout, id) : vc.splitVoice(db, id, body.bark_ids, now()))
      }
      if ((req.method === 'GET' || req.method === 'HEAD') && (x = m(/^\/api\/barks\/(\d+)\/audio$/))) {
        const buf = vc.barkWav(db, layout, Number(x[1]))
        res.writeHead(200, { 'content-type': 'audio/wav', 'content-length': buf.length, 'cache-control': 'private, max-age=300', 'x-content-type-options': 'nosniff' })
        return res.end(req.method === 'HEAD' ? undefined : buf)
      }
      if (req.method === 'GET' && p === '/api/coverage') return send(res, 200, coverageForDay(db, url.searchParams.get('day') ?? '', cfg.timezone))
      if (req.method === 'GET' && p === '/api/history') return send(res, 200, historyFor({ db, cfg, now: now(), days: url.searchParams.get('days') ?? 14 }))
      if (req.method === 'GET' && p === '/api/stats') return send(res, 200, statsFor({ db, cfg, layout, now: now(), days: url.searchParams.get('days') ?? 30, mode: url.searchParams.get('mode') ?? 'detected' }))
      if (req.method === 'GET' && p === '/api/cameras') return send(res, 200, { cameras: db.prepare('SELECT id, name, enabled, source FROM devices').all() })
      if (req.method === 'POST' && (x = m(/^\/api\/ctl\/(pause|resume)$/))) {
        await readJson(req)
        const fn = ctl[x[1]]
        if (!fn) throw new api.HttpError(501, `${x[1]} is not available`)
        return send(res, 200, (await fn()) ?? { ok: true })
      }
      throw new api.HttpError(404, 'not found')
    } catch (e) {
      const status = e instanceof api.HttpError || e instanceof vc.VoiceError ? e.status : 500
      if (status === 500) console.error('ui error', String(e?.message ?? e).slice(0, 200))
      if (!res.headersSent) send(res, status, { error: status === 500 ? 'internal error' : e.message })
      else res.end()
    }
  })
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(port, bind, resolve) })
  return { server, port: server.address().port, bind, close: () => new Promise((r) => { server.close(r); server.closeAllConnections?.() }) }
}
