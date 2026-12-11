// Config loading with defaults (DESIGN 4.3, Revision 2). config.json lives in RBL_HOME.
import fs from 'node:fs'

const ID_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/

export const DEFAULTS = {
  timezone: 'America/Denver',
  // [{ id: 'front', kind: 'rtsp', label: 'Front yard', url: 'rtsp://host:554/path', username: 'admin', enabled: true }]
  // The password is never in the config: it is read from secrets/rtsp-<id> (see `rbl source set-password`).
  sources: [],
  capture: {
    chunk_seconds: 60, first_audio_timeout_s: 30,
    stall_s: 15,            // no audio bytes for this long: kill and restart ffmpeg
    liveness_s: 3,          // audio newer than this counts as listening; older is not_listening until the watchdog fires
    backoff_s: [2, 5, 15, 30, 60], reconnect_after_audio_s: 1,
  },
  classifier: { threshold: 0.3, review_min_peak: 0.5, python: null },
  // min_hot_frames: a low-confidence group (peak under classifier.review_min_peak) needs at least this many
  // frames over the threshold to become an episode; weaker blips stay in the detections table only.
  episodes: { merge_gap_s: 60, pad_s: 60, min_hot_frames: 3 },
  night: { start: '22:00', end: '07:00' },
  // Where the microphone is, for sunrise and sunset in the History view: { lat, lon } in degrees, north and east
  // positive. Town-level accuracy is enough. Leave null to show no sun times.
  location: { lat: null, lon: null },
  // Weather for the History view, off by default. When on, the daemon asks open-meteo.com once an hour for the
  // weather at `location`, rounded to two decimals; nothing else leaves the machine. units: 'metric' or 'us'.
  weather: { enabled: false, units: 'metric' },
  // unreviewed_days: an episode still waiting for review this long after it ended expires (its audio is released
  // and its excerpt deleted). 0 turns that off. Confirmed episodes are evidence and never expire.
  retention: { buffer_hours: 24, rejected_grace_days: 7, unreviewed_days: 30 },
  // Optional video beside the audio: the camera's video stream is copied (never re-encoded) into one-minute MP4 files by the
  // same ffmpeg. Video is kept only where it overlaps an episode, and never longer than keep_days; everything else is
  // deleted after buffer_hours. codec_tag: 'hvc1' makes H.265 files play in Safari and QuickTime (leave null for H.264).
  video: { enabled: false, chunk_seconds: 60, buffer_hours: 2, keep_days: 30, codec_tag: null },
  review: { bind: '127.0.0.1', port: 8765, reviewer: '', password_hash: null },
  // Rule reviewer, off unless the owner turns it on: pending episodes with at most reject_max_active_s seconds of
  // detected barking are rejected and those with more than confirm_min_active_s are accepted, both recorded with
  // reviewer 'rule'. Everything in between waits for the owner. Set the limits from your own review decisions.
  // confirm_min_barks: when set, accepting also needs at least this many separate barks in the episode's estimate.
  auto_review: { enabled: false, reject_max_active_s: 1.6, confirm_min_active_s: 6, confirm_min_barks: null },
  // The page for someone else to hear recordings (rbl share, rbl report --publish). days: how many days up to the
  // report's last day the page covers. publish_command: the upload command, run inside the site folder, for example
  // ["npx", "vercel", "deploy", "--prod", "--yes"]; null means publishing is not set up. url: the page's address,
  // used after each upload to check that it refuses a visitor without the password.
  share: { days: 7, publish_command: null, url: '' },
  worker: { lag_alert_min: 30, poll_s: 5 },
  storage: { media_root: null },
  // Optional lines for the printed report (kept in your config.json, never in git): { title, location, prepared_by }
  report: { title: '', location: '', prepared_by: '' },
}

function merge(base, over) {
  if (Array.isArray(base) || typeof base !== 'object' || base === null) return over === undefined ? base : over
  const out = { ...base }
  for (const [k, v] of Object.entries(over ?? {})) {
    out[k] = k in base && base[k] && typeof base[k] === 'object' && !Array.isArray(base[k]) ? merge(base[k], v) : v
  }
  return out
}

export function parseConfig(obj) {
  const cfg = merge(DEFAULTS, obj ?? {})
  if (!(cfg.capture.chunk_seconds > 0)) throw new Error('capture.chunk_seconds must be positive')
  if (!(cfg.classifier.threshold > 0 && cfg.classifier.threshold < 1)) throw new Error('classifier.threshold must be between 0 and 1')
  if (!Array.isArray(cfg.sources)) throw new Error('sources must be a list')
  const ids = new Set()
  cfg.sources = cfg.sources.map((s, i) => {
    if (!s || typeof s !== 'object') throw new Error(`sources[${i}] must be an object`)
    if (s.kind !== 'rtsp') throw new Error(`sources[${i}].kind must be "rtsp"`)
    if (!ID_RE.test(String(s.id ?? ''))) throw new Error(`sources[${i}].id must be 1 to 32 characters of a-z, 0-9, "-" or "_"`)
    if (ids.has(s.id)) throw new Error(`duplicate source id "${s.id}"`)
    ids.add(s.id)
    let u
    try { u = new URL(String(s.url)) } catch { throw new Error(`sources[${i}].url is not a valid URL`) }
    if (u.protocol !== 'rtsp:' && u.protocol !== 'rtsps:') throw new Error(`sources[${i}].url must start with rtsp://`)
    if (u.username || u.password) throw new Error(`sources[${i}].url must not contain a user name or password (use "username" and secrets/rtsp-${s.id})`)
    if (typeof s.username !== 'string' || !s.username) throw new Error(`sources[${i}].username is required`)
    return { enabled: true, label: s.id, ...s }
  })
  return cfg
}

export function loadConfig(file) {
  let raw = {}
  try { raw = JSON.parse(fs.readFileSync(file, 'utf8')) } catch (e) { if (e.code !== 'ENOENT') throw new Error(`cannot read ${file}: ${e.message}`) }
  return parseConfig(raw)
}
