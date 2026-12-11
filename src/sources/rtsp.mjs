// Local RTSP camera source (ONVIF or any RTSP camera with a microphone). One ffmpeg process per
// session reads the audio only (-vn) over TCP and writes 60 s FLAC chunks at the stream's native sample
// rate (8 kHz for G.711 cameras; nothing is upsampled in storage). A second ffmpeg output sends the same
// audio as raw PCM to a pipe: its arrival is the liveness signal, and `rbl source test` measures it.
//
// Credentials: the password is read from secrets/rtsp-<id> when a session opens. ffmpeg has no other way
// to take it, so the URL with the percent-encoded user name and password is built in memory and appears in
// ffmpeg's own argument list for the life of the process (visible to this user's `ps`; never written to a file,
// the database or a log). Everything that comes back from ffmpeg is scrubbed before it is stored or logged.
import fs from 'node:fs'
import { spawn } from 'node:child_process'
import { readSecret } from '../core/secrets.mjs'
import { registerSecret } from '../core/log.mjs'
import { segmentOutputArgs, videoSegmentArgs } from '../capture/chunks.mjs'

const enc = (s) => encodeURIComponent(s).replace(/[!'()*]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase())

// The URL ffmpeg gets. user and password are percent-encoded (including characters encodeURIComponent keeps).
export function buildUrl(entry, password) {
  const u = new URL(entry.url)
  return `${u.protocol}//${enc(entry.username)}:${enc(password)}@${u.host}${u.pathname}${u.search}`
}

// Returns a function that removes the password (plain and encoded forms) and any user:password@ from a string.
export function makeScrubber(password) {
  const forms = new Set([password, encodeURIComponent(password), encodeURI(password), enc(password)])
  return (text) => {
    let s = String(text)
    for (const f of forms) if (f && s.includes(f)) s = s.split(f).join('[redacted]')
    return s.replace(/([a-z][a-z0-9+.-]*:\/\/)[^/@\s]*@/gi, '$1[redacted]@')
  }
}

// video: null, or { dir, seconds, tag } to also copy the camera's video stream into one-minute MP4 files.
export function ffmpegArgs({ url, dir = null, chunkSeconds = 60, ioTimeoutS = 10, maxSeconds = null, video = null }) {
  const a = ['-hide_banner', '-nostats', '-nostdin', '-loglevel', 'info', '-rtsp_transport', 'tcp', '-timeout', String(Math.round(ioTimeoutS * 1e6)), '-i', url]
  if (dir) a.push('-map', '0:a:0', '-vn', '-c:a', 'flac', ...segmentOutputArgs(dir, chunkSeconds))
  if (video) a.push(...videoSegmentArgs(video.dir, video.seconds, video.tag))
  a.push('-map', '0:a:0', '-vn', '-c:a', 'pcm_s16le', '-flush_packets', '1', ...(maxSeconds ? ['-t', String(maxSeconds)] : []), '-f', 's16le', 'pipe:1')
  return a
}

// "Stream #0:0: Audio: pcm_mulaw, 8000 Hz, mono, s16, 64 kb/s" -> { codec, sampleRate, layout }
export function parseAudioLine(line) {
  const m = /Stream #0:\d+[^:]*: Audio: (\w+)[^,]*, (\d+) Hz, ([^,]+)/.exec(line)
  return m ? { codec: m[1], sampleRate: Number(m[2]), layout: m[3].trim() } : null
}

// Starts ffmpeg and wires the pipe and stderr. Returns { proc, ended, stop(reason), info(), stats() }.
export function startCapture({ entry, password, dir = null, chunkSeconds = 60, ioTimeoutS = 10, maxSeconds = null, video = null, onPcm = null, spawnFn = spawn, ffmpegBin = 'ffmpeg', stallMs = 0, tickMs = 250, now = Date.now }) {
  const scrub = makeScrubber(password)
  registerSecret(password, { minLen: 1 })
  const url = buildUrl(entry, password)
  if (dir) fs.mkdirSync(dir, { recursive: true })
  const proc = spawnFn(ffmpegBin, ffmpegArgs({ url, dir, chunkSeconds, ioTimeoutS, maxSeconds, video }), { stdio: ['ignore', 'pipe', 'pipe'] })
  const st = { audioBytes: 0, firstAudioMs: null, lastAudioMs: null, audio: null, stderr: [], closeReason: null, code: null, signal: null, spawnError: null }
  let ended
  const done = new Promise((r) => { ended = r })
  let killTimer = null
  const stop = (reason = 'shutdown') => {
    if (!st.closeReason) st.closeReason = reason
    try { proc.kill('SIGTERM') } catch {}
    if (!killTimer) { killTimer = setTimeout(() => { try { proc.kill('SIGKILL') } catch {} }, 3000); killTimer.unref?.() }
  }
  proc.stdout.on('data', (buf) => {
    const t = now()
    st.audioBytes += buf.length
    st.firstAudioMs ??= t; st.lastAudioMs = t
    onPcm?.(buf, t)
  })
  let partial = ''
  const takeLines = (final = false) => {
    const lines = partial.split('\n'); partial = final ? '' : lines.pop()
    for (const raw of lines) {
      const line = scrub(raw).trim(); if (!line) continue
      if (!st.audio) { const a = parseAudioLine(line); if (a) st.audio = a }
      st.stderr.push(line); if (st.stderr.length > 8) st.stderr.shift()
    }
  }
  proc.stderr.on('data', (d) => { partial += d.toString('utf8'); takeLines() })
  const watchdog = stallMs > 0 ? setInterval(() => {
    if (st.lastAudioMs != null && now() - st.lastAudioMs > stallMs && !st.closeReason) stop('stall')
  }, tickMs) : null
  watchdog?.unref?.()
  proc.on('error', (e) => { st.spawnError = scrub(e.message); st.closeReason ??= 'spawn_failed'; clearInterval(watchdog); ended() })
  proc.on('close', (code, signal) => {
    clearInterval(watchdog); clearTimeout(killTimer); takeLines(true)
    st.code = code; st.signal = signal
    st.closeReason ??= 'ffmpeg_exit'
    ended()
  })
  return {
    proc, ended: done, stop,
    info: () => ({ reason: st.closeReason, code: st.code, signal: st.signal, audio: st.audio, error: st.spawnError, stderr_tail: st.stderr.slice(-4) }),
    stats: () => ({ audioBytes: st.audioBytes, firstAudioMs: st.firstAudioMs, lastAudioMs: st.lastAudioMs, audio: st.audio }),
  }
}

// Source for the capture runner (see src/capture/session.mjs). One instance per configured camera.
export function createRtspSource({ entry, layout, stallS = 15, readPassword = readSecret, startFn = startCapture }) {
  return {
    name: 'rtsp',
    async openSession(device, { dir, chunkSeconds, onAudio, video = null }) {
      let password
      try { password = readPassword(layout, entry.id) } catch (e) { throw Object.assign(new Error(e.message), { code: 'NO_SECRET' }) }
      const cap = startFn({ entry, password, dir, chunkSeconds, video, stallMs: stallS * 1000, onPcm: (_b, t) => onAudio(t) })
      const a = () => cap.stats().audio
      return {
        ended: cap.ended,
        stop: () => cap.stop('shutdown'),
        closeInfo: () => cap.info(),
        stats: () => ({ codec: a() ? `${a().codec} ${a().sampleRate} Hz ${a().layout}` : null, audioBytes: cap.stats().audioBytes, videoBytes: 0 }),
        diag: () => ({ audio: a(), stderr_tail: cap.info().stderr_tail }),
      }
    },
    async close() {},
  }
}

// `rbl source test`: record `seconds` of audio, no files, and measure it.
export async function testSource({ entry, password, seconds = 30, startFn = startCapture, now = Date.now, ioTimeoutS = 10 }) {
  let sumSq = 0, peak = 0, samples = 0, maxGapMs = 0, prev = null
  const t0 = now()
  const cap = startFn({
    entry, password, maxSeconds: seconds, ioTimeoutS, now,
    onPcm: (buf, t) => {
      if (prev !== null) maxGapMs = Math.max(maxGapMs, t - prev)
      prev = t
      const n = buf.length >> 1
      for (let i = 0; i < n; i++) { const v = buf.readInt16LE(i * 2) / 32768; sumSq += v * v; const a = Math.abs(v); if (a > peak) peak = a }
      samples += n
    },
  })
  const hard = setTimeout(() => cap.stop('test_timeout'), (seconds + 15) * 1000)
  await cap.ended; clearTimeout(hard)
  const info = cap.info(), st = cap.stats()
  const rate = info.audio?.sampleRate ?? null
  const audioS = rate ? samples / rate : null
  const spanS = st.firstAudioMs != null ? (st.lastAudioMs - st.firstAudioMs) / 1000 : 0
  const db = (x) => (x > 0 ? 20 * Math.log10(x) : -Infinity)
  return {
    ok: samples > 0, codec: info.audio?.codec ?? null, sample_rate: rate, layout: info.audio?.layout ?? null,
    audio_s: audioS, wall_s: (now() - t0) / 1000, rms_dbfs: db(samples ? Math.sqrt(sumSq / samples) : 0), peak_dbfs: db(peak), max_gap_s: maxGapMs / 1000,
    continuous: Boolean(rate && samples && maxGapMs <= 1000 && audioS >= 0.97 * spanS - 0.5),
    reason: info.reason, error: info.error, stderr_tail: info.stderr_tail,
  }
}
